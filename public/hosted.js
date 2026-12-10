"use strict";
const select = (id) => document.getElementById(id);
const notice = (text) => { select("notice").textContent = text; };
const field = (form, name) => form.elements.namedItem(name);
async function api(path, method = "GET", data) {
  const response = await fetch("/api" + path, {
    method, redirect: "error",
    ...(data === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(data) }),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status, code: result.invitationCode });
  return result;
}
function element(tag, text) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}
function action(label, handle) {
  const button = element("button", label);
  button.type = "button";
  button.addEventListener("click", () => operate(button, handle));
  return button;
}
async function operate(button, handle) {
  if (button) button.disabled = true;
  notice("");
  try { await handle(); } catch (error) { notice(error.message || "The request could not be completed."); }
  finally { if (button) button.disabled = false; }
}
function submit(id, handle) {
  select(id).addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    operate(form.querySelector('button[type="submit"]'), () => handle(form, Object.fromEntries(new FormData(form))));
  });
}
function options(input, items, label) {
  const current = input.value;
  input.replaceChildren(new Option(label, ""), ...items.map((item) => new Option(item.name, item.id)));
  if (items.some((item) => item.id === current)) input.value = current;
}
function renderReport(run) {
  select("report-caption").textContent = "Run " + run.runId + " · " + run.status;
  const lines = run.evidence.map((check) => {
    const title = [check.method, check.path, check.status ? "HTTP " + check.status : null, check.outcome, check.ms !== undefined ? check.ms + " ms" : null].filter(Boolean).join(" · ");
    const line = element("li", title);
    if (check.reason) line.append(element("p", check.reason));
    if (check.assertions?.length) {
      const list = element("ul");
      for (const item of check.assertions) {
        const expected = item.expected ?? item.expectedMaxMs;
        const observed = item.observed ?? item.observedMs;
        list.append(element("li", (item.passed ? "Passed" : "Failed") + " · " + item.kind +
          (expected !== undefined ? " · expected " + expected : "") + (observed !== undefined ? " · observed " + observed : "")));
      }
      line.append(list);
    }
    return line;
  });
  select("results").replaceChildren(...lines);
  select("preview").hidden = !run.bodyPreview;
  select("response").textContent = run.bodyPreview || "";
  select("report-link").href = "/runs/" + encodeURIComponent(run.runId);
  select("report-link").hidden = window.location.pathname === select("report-link").pathname;
}
function environmentItem(env) {
  const item = element("li");
  item.append(element("strong", env.name), element("p", env.origin + (env.verified ? " · Verified" : " · Awaiting DNS verification")));
  const actions = element("div");
  actions.className = "row";
  if (!env.verified) {
    item.append(element("p", "Add a DNS TXT record at _packetlark." + new URL(env.origin).hostname), element("code", "packetlark=" + env.proof));
    actions.append(action("Verify DNS", async () => { await api("/environments/" + env.id + "/verify", "POST"); await refresh(); }));
  }
  actions.append(action("Remove", async () => {
    if (!window.confirm("Remove this environment and its saved credential?")) return;
    await api("/environments/" + env.id, "DELETE");
    await refresh();
  }));
  item.append(actions);
  if (env.verified) {
    const details = element("details");
    details.append(element("summary", env.hasCredential ? "Replace or remove credential" : "Save credential"));
    const form = element("form");
    const mode = element("select");
    mode.append(new Option("Bearer token", "bearer"), new Option("API key", "api-key"), new Option("No credential", "none"));
    const header = element("input");
    header.placeholder = "X-API-Key";
    header.maxLength = 64;
    const secret = element("input");
    secret.type = "password";
    secret.autocomplete = "off";
    secret.maxLength = 4096;
    for (const [title, input] of [["Type", mode], ["API-key header", header], ["Credential value", secret]]) {
      const label = element("label", title);
      label.append(input);
      form.append(label);
    }
    form.append(action("Save credential", async () => {
      try { await api("/environments/" + env.id + "/credential", "POST", { mode: mode.value, name: header.value, value: secret.value }); }
      finally { secret.value = ""; }
      await refresh();
    }));
    details.append(form);
    item.append(details);
  }
  return item;
}
function suiteItem(suite) {
  const item = element("li");
  const row = element("div");
  row.className = "row";
  row.append(element("strong", suite.name), action("Edit", () => {
    const editor = select("suite-editor");
    field(editor, "id").value = suite.id;
    field(editor, "name").value = suite.name;
    field(editor, "checks").value = JSON.stringify(suite.checks, null, 2);
    select("suite-details").open = true;
    field(editor, "name").focus();
  }), action("Delete", async () => {
    if (!window.confirm("Delete this suite?")) return;
    await api("/suites/" + suite.id, "DELETE");
    await refresh();
  }));
  item.append(row);
  return item;
}
async function refresh() {
  const state = await api("/workspace");
  select("welcome").hidden = true;
  select("workspace").hidden = false;
  select("logout").hidden = false;
  for (const input of document.querySelectorAll(".environment")) {
    options(input, state.environments.filter((env) => env.verified), "Choose an approved environment");
  }
  options(select("suite-selection"), state.suites, "Choose a suite");
  select("environment-list").replaceChildren(...state.environments.map(environmentItem));
  select("suite-list").replaceChildren(...state.suites.map(suiteItem));
  select("run-list").replaceChildren(...state.runs.map((run) => {
    const item = element("li");
    const link = element("a", run.status + " · " + new Date(run.startedAt).toLocaleString());
    link.href = "/runs/" + encodeURIComponent(run.runId);
    item.append(link);
    return item;
  }));
}
let pendingRun;
async function run(spec) {
  const description = JSON.stringify(spec);
  const requestKey = pendingRun?.description === description ? pendingRun.requestKey : crypto.randomUUID();
  pendingRun = { description, requestKey };
  const result = await api("/runs", "POST", { ...spec, requestKey });
  if (result.status !== "running") pendingRun = undefined;
  renderReport(result);
  await refresh();
}
submit("composer", async (_, { environmentId, method, path, status, maxMs, schema }) => {
  await run({ environmentId, checks: [{ method, path, ...(status ? { status: Number(status) } : {}),
    ...(maxMs ? { maxMs: Number(maxMs) } : {}), ...(schema ? { schema: JSON.parse(schema) } : {}) }] });
});
submit("suite-run", async (_, { environmentId, suiteId }) => run({ environmentId, suiteId }));
submit("new-environment", async (form, data) => { await api("/environments", "POST", data); form.reset(); await refresh(); });
submit("suite-editor", async (form, data) => {
  await api(data.id ? "/suites/" + data.id : "/suites", data.id ? "PUT" : "POST", { name: data.name, checks: JSON.parse(data.checks) });
  form.reset();
  await refresh();
});
(async () => {
  try {
    await refresh();
    if (location.pathname.startsWith("/runs/")) renderReport(await api(location.pathname));
  } catch (error) {
    if (error.status === 401 || error.code) {
      select("login").href = "/auth/login?next=" + encodeURIComponent(location.pathname);
      if (error.code) {
        select("logout").hidden = false;
        notice(error.message + " Share this invitation code with the beta administrator: " + error.code);
      }
      return;
    }
    notice(error.message);
  }
})();
