import { readFile, lstat, realpath, mkdir, link, rm, writeFile } from "node:fs/promises";
import { join, dirname, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { HOME } from "./config.js";
import { listRecords } from "./browser-library.js";

const id = z.string().uuid();
const schemas = {
  browser_change_requests: z.object({ include_resolved: z.boolean().default(false) }).strict(),
  browser_change_request: z.object({ id, include_images: z.boolean().default(false) }).strict(),
  browser_change_reply: z.object({ id, reply: z.string().trim().min(1).max(4000) }).strict(),
};
export const requestSchemas = Object.fromEntries(Object.entries(schemas).map(([name, schema]) =>
  [name, z.toJSONSchema(schema, { io: "input" })]));
const attachment = z.object({ filename: z.string().max(255), extension: z.enum(["png", "jpg"]) });
const requestSchema = z.object({ id, origin: z.string().url(), name: z.string().max(80),
  message: z.string().max(4000), created: z.number().int(), attachments: z.array(attachment).max(2) });
const imageLimits = 2 * 1024 * 1024;

async function getImage(request, index) {
  const { extension } = request.attachments[index];
  const base = await realpath(join(HOME, "library", "change-requests")) + sep;
  const file = join(base, "images", request.id, `${index}.${extension}`);
  const info = await lstat(file);
  if (!info.isFile() || info.size > imageLimits || !(await realpath(file)).toLowerCase().startsWith(base.toLowerCase())) {
    throw new Error("A request attachment is unavailable.");
  }
  const bytes = await readFile(file);
  if (bytes.length > imageLimits || (extension === "png" ? !bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) :
    !bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")))) throw new Error("A request image is invalid.");
  return { type: "image", mimeType: extension === "png" ? "image/png" : "image/jpeg", data: bytes.toString("base64") };
}

async function saveReply(id, reply) {
  const file = join(HOME, "library", "change-replies", id + ".json");
  const stage = file + "." + randomUUID();
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(stage, JSON.stringify({ id, reply, resolved: Date.now() }), { flag: "wx" });
    await link(stage, file);
  } catch (error) {
    if (error.code === "EEXIST") throw new Error("This request already has a reply.");
    throw error;
  } finally { await rm(stage, { force: true }); }
}

export async function changeRequest(name, input) {
  const args = schemas[name].parse(input);
  const [requests, replies] = await Promise.all([listRecords("change-requests"), listRecords("change-replies")]);
  const replied = new Map(replies.map(item => [item.id, item]));
  const entries = requests.flatMap(item => {
    const result = requestSchema.safeParse(item);
    return result.success ? [result.data] : [];
  });
  if (name === "browser_change_requests") {
    return { data: entries.filter(item => args.include_resolved || !replied.has(item.id))
      .sort((a, b) => b.created - a.created).slice(0, 30)
      .map(({ id, name: title, origin, created }) => ({ id, title, origin, created, resolved: replied.has(id) })) };
  }
  const request = entries.find(item => item.id === args.id);
  if (!request) throw new Error("No change request matches that ID.");
  if (name === "browser_change_reply") {
    await saveReply(request.id, args.reply);
    return { data: { id: request.id, resolved: true } };
  }
  const saved = replied.get(request.id);
  return { data: { ...request, reply: saved?.reply, resolved: saved?.resolved },
    images: args.include_images ? await Promise.all(request.attachments.map((_, index) => getImage(request, index))) : [] };
}
