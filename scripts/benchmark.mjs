
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { getEncoding } from "js-tiktoken";
import { fileURLToPath } from "node:url";
import { Driver } from "../host/wintether-driver.js";
import { execFileSync } from "node:child_process";

const engine = new Driver();
const client = new Client({ name: "wintether-benchmark", version: "1" });
const transport = new StdioClientTransport({
  command: process.execPath, args: [fileURLToPath(new URL("../host/wintether.js", import.meta.url))],
});
const encoding = getEncoding("o200k_base");
const tokens = data => encoding.encode(JSON.stringify(data)).length;
try {
  await client.connect(transport);
  const tools = (await client.listTools()).tools;
  const baseline = [...(await engine.ready()).values()];
  for (let n = 0; n < 5; n++) await client.listTools();
  const elapsed = [];
  for (let n = 0; n < 100; n++) {
    const start = performance.now();
    await client.listTools();
    elapsed.push(performance.now() - start);
  }
  elapsed.sort((a, b) => a - b);
  const percentile = level => elapsed[Math.ceil(elapsed.length * level) - 1];
  const memory = execFileSync("tasklist.exe", ["/FI", `PID eq ${transport.pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8" });
  console.log(JSON.stringify({
    tokenizer: "o200k_base", initialToolTokens: tokens(tools), engineToolTokens: tokens(baseline),
    warmSamples: elapsed.length,
    warmListToolsP50Ms: percentile(.50),
    warmListToolsP95Ms: percentile(.95),
    warmListToolsP99Ms: percentile(.99),
    hostWorkingSet: memory.trim().match(/"([^"]+)"\s*$/)?.[1] ?? null,
  }, null, 2));
} finally {
  await Promise.allSettled([client.close(), engine.close()]);
}
