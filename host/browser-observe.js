
export async function readFrame(frame, { query, limit }) {
  return frame.evaluateHandle(({ query, limit }) => {
    const elements = [];
    const rows = [];
    const hits = query?.toLowerCase();
    const clean = value => String(value || "").replace(/\s+/g, " ").trim().slice(0, 160);
    const selector = "a[href],button,input:not([type=hidden]),textarea,select,summary,[role],[contenteditable=true],h1,h2,h3,p,td,th,li";
    const types = { a: "link", button: "button", input: "textbox", textarea: "textbox",
      select: "combobox", summary: "button", p: "paragraph", td: "cell", th: "columnheader", li: "listitem" };
    let complete = true;
    const roots = [document];
    for (const root of roots) {
      for (const node of root.querySelectorAll("*")) {
        if (node.shadowRoot) roots.push(node.shadowRoot);
        if (!node.matches(selector) || !node.getClientRects().length ||
            ["hidden", "collapse"].includes(getComputedStyle(node).visibility) ||
            node.closest('[aria-hidden="true"]')) continue;
        const tag = node.localName;
        const inputType = node.getAttribute("type")?.toLowerCase();
        const role = node.getAttribute("role") || (tag === "input" && ["checkbox", "radio", "button", "submit", "file"].includes(inputType)
          ? (inputType === "submit" || inputType === "file" ? "button" : inputType)
          : /^h[1-3]$/.test(tag) ? "heading" : types[tag] || "textbox");
        const labelled = node.getAttribute("aria-labelledby")?.split(/\s+/).map(id => root.getElementById?.(id)?.textContent || "").join(" ");
        const labels = Array.from(node.labels || [], label => label.innerText).join(" ");
        const name = clean(node.getAttribute("aria-label") || labelled || labels ||
          (tag === "input" && ["button", "submit"].includes(inputType) ? node.value : "") ||
          node.innerText || node.getAttribute("placeholder") || node.getAttribute("title"));
        const actionable = !["heading", "paragraph", "cell", "columnheader", "listitem"].includes(role);
        if ((!name && !actionable) || (hits && !name.toLowerCase().includes(hits) && !role.includes(hits))) continue;
        if (rows.length >= limit) {
          complete = false;
          break;
        }
        rows.push({ role, name, actionable, disabled: node.matches(":disabled,[aria-disabled=true]"), checked: node.matches(":checked") });
        elements.push(node);
      }
      if (!complete) break;
    }
    return { rows, elements, complete };
  }, { query, limit });
}
