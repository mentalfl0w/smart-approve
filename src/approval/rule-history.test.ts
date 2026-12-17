import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFamily, RuleHistory, validActivity } from "./rule-history";
import type { Activity } from "./rule-types";

const input: Activity = {
  project: "/private/workspace", scope: "ssh -p 2222 alice@host", model: "@current", activity: "read-container-logs",
};
const { project, scope, model } = input;
const month = 30 * 24 * 60 * 60 * 1000;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "sa-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "history.json");
  let now = 10_000;
  const history = new RuleHistory(file, () => now);
  const record = (root: string, ...sessions: string[]) => {
    for (const id of sessions) history.record({ ...input, project: root }, id);
  };
  const suggestions = (root = project) => history.suggestions(root, model);
  return { history, file, record, suggestions, advance: (ms: number) => { now += ms; } };
}

test("project history needs three matching approvals and two sessions, including after reopening", t => {
  const { history, file, record, suggestions } = fixture(t);
  record(project, "first", "second");
  for (const other of [
    { scope: "ssh -p 2222 bob@host" }, { scope: "ssh -p 22 alice@host" }, { scope: "ssh alice@host" },
    { scope: "/usr/bin/docker" }, { model: "provider/chat" }, { activity: "list-containers" }, { project: "/other" },
  ]) history.record({ ...input, ...other }, "third");
  assert.deepEqual(suggestions(), []);
  record(project, "first");
  assert.deepEqual(suggestions("/other"), []);
  assert.deepEqual(history.suggestions(project, "provider/chat"), []);
  const [suggestion] = new RuleHistory(file).suggestions(project, model);
  assert.deepEqual(suggestion, { ...input, key: suggestion.key, level: "project", count: 3, sessions: 2, projects: 1 });
  record("/other", "third", "third");
  assert.deepEqual(suggestions("/other"), []);
  record("/other", "fourth");
  assert.equal(suggestions("/other")[0].count, 4);
});

test("legacy read/inspect counters share one offer without rewriting history on lookup", t => {
  const { history, file, suggestions } = fixture(t);
  const read = { ...input, activity: "read-pipeline-job-logs" };
  const inspect = { ...input, activity: "inspect-pipeline-job-logs" };
  history.record(read, "first");
  history.record(read, "first");
  history.record({ ...input, activity: "inspect-pipeline-logs" }, "second");
  history.record({ ...input, activity: "view-pipeline-job-logs" }, "second");
  // Recreate a v1 file written before the two verbs shared a bucket.
  const before = readFileSync(file, "utf8").replace("view-pipeline-job-logs", inspect.activity);
  writeFileSync(file, before);
  const [offer] = suggestions();
  assert.deepEqual(suggestions(), [{ ...read, key: offer.key, level: "project", count: 3, sessions: 2, projects: 1 }]);
  assert.deepEqual(history.activities(scope, model), [read.activity, "inspect-pipeline-logs"]);
  assert.deepEqual(history.suggestion(inspect), offer);
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal(history.record(inspect, "second"), read.activity);
  assert.equal(new RuleHistory(file).suggestion(read)?.count, 4);
  assert.throws(() => history.dismiss(offer, "never"));
});

test("confirmed synonyms pool each project and session once, including future approvals under old labels", t => {
  const { history, file, record, suggestions } = fixture(t);
  const view = { ...input, activity: "view-service-output" };
  const inspect = { ...input, activity: "inspect-service-logs" };
  record(project, "one", "one");
  history.record(view, "one");
  const label = history.record(inspect, "one", [view.activity, input.activity, view.activity]);
  assert.deepEqual(suggestions(), []); // four approvals, still only one session
  const reopened = new RuleHistory(file);
  assert.equal(reopened.record(input, "two"), label);
  assert.deepEqual(reopened.activities(scope, model), [label]);
  assert.equal(reopened.suggestion(view)?.count, 5);
  assert.deepEqual(reopened.suggestion(inspect), reopened.suggestion(input));
  // Another session may have reviewed an old hint just before the merge.
  reopened.record({ ...input, activity: "show-service-output", project: "/b" }, "two", [input.activity]);
  assert.equal(reopened.suggestion({ ...input, project: "/b" }), undefined);
  reopened.record({ ...inspect, project: "/c" }, "three");
  const [offer] = suggestions("/b");
  assert.deepEqual(suggestions("/b"), [{ ...input, key: offer.key, project: "/b", activity: label,
    level: "global", count: 7, sessions: 3, projects: 3 }]);
});

test("only exact known read labels in this scope and model can be claimed", t => {
  const { history, file, record, suggestions } = fixture(t);
  const write = { ...input, activity: "delete-container-logs" };
  const other = { ...input, activity: "view-service-logs" };
  record(project, "one", "two");
  for (const variant of [{ scope: "ssh other" }, { model: "@tiny" }]) {
    history.record({ ...other, ...variant }, "one");
    history.record({ ...input, ...variant }, "two");
  }
  history.record(write, "three", [input.activity]);
  history.record(input, "three", [write.activity, other.activity, "read-secret", "read-unknown", "read /tmp/x"]);
  assert.equal(readFamily(write.activity), undefined);
  assert.equal(readFamily("read-secret"), undefined);
  assert.equal(suggestions()[0].count, 3);
  assert.equal(history.suggestion(write), undefined);
  assert.equal(history.suggestion(other), undefined);
  assert.deepEqual(history.activities("ssh other", model), [input.activity, other.activity]);
  assert.deepEqual(history.activities(scope, "@tiny"), [input.activity, other.activity]);
  assert.doesNotMatch(readFileSync(file, "utf8"), /read-secret|read-unknown|read \/tmp/);
  history.record(other, "four", ["read-container-log", "read-container-logs-extra"]);
  assert.equal(suggestions()[0].count, 3);
});

test("pooling keeps the later snooze and never revives a permanent global refusal", t => {
  const { history, record, suggestions, advance } = fixture(t);
  const view = { ...input, activity: "view-service-output" };
  record(project, "one", "two", "three");
  for (const session of ["one", "two", "three"]) history.record(view, session);
  history.dismiss(suggestions()[0], "later");
  advance(100);
  history.dismiss(suggestions()[0], "later");
  const merged = history.record(input, "four", [view.activity]);
  assert.deepEqual(suggestions(), []);
  record("/b", "one");
  record("/c", "two");
  advance(month - 1);
  assert.deepEqual(suggestions(), []);
  assert.equal(suggestions("/b")[0].level, "global");
  advance(1);
  history.dismiss(suggestions()[0], "never");
  const show = { ...input, activity: "show-service-logs" };
  for (const session of ["one", "two", "three"]) history.record(show, session);
  history.dismiss(suggestions()[0], "later");
  history.record(show, "four", [merged]);
  advance(2 * month);
  assert.deepEqual(suggestions("/b"), []);
  assert.deepEqual(suggestions(), []);
});

test("a project grant survives a merge but still allows promotion across projects", t => {
  const { history, record, suggestions } = fixture(t);
  record(project, "one", "two", "three");
  history.dismiss(suggestions()[0], "accepted");
  const view = { ...input, activity: "view-service-output" };
  history.record(view, "one");
  history.record(view, "four", [input.activity]);
  assert.deepEqual(suggestions(), []);
  record("/b", "one");
  record("/c", "two");
  assert.equal(suggestions()[0].level, "global");
});

test("global needs five approvals across three projects and only appears in related projects", t => {
  const { history, record, suggestions } = fixture(t);
  record(project, "one", "two");
  record("/b", "one");
  record("/c", "three");
  assert.deepEqual(suggestions(), []);
  history.record({ ...input, project: "/unrelated", activity: "inspect-images" }, "one");
  history.record({ ...input, project: "/unrelated", model: "@tiny" }, "one");
  history.record({ ...input, project: "/unrelated", scope: "ssh -p2222 alice@host" }, "one");
  record(project, "one");
  const [global] = suggestions();
  assert.deepEqual(suggestions(), [{ ...input, key: global.key, level: "global", count: 5, sessions: 3, projects: 3 }]);
  assert.equal(suggestions("/b")[0].level, "global");
  assert.deepEqual(suggestions("/unrelated"), []);
});

test("later lasts exactly 30 days; global dismissals never fall back to eligible project suggestions", t => {
  const { history, record, suggestions, advance } = fixture(t);
  record(project, "one", "two", "one");
  const [first] = suggestions();
  history.dismiss(first, "later");
  advance(month - 1);
  assert.deepEqual(suggestions(), []);
  advance(1);
  assert.equal(suggestions()[0].level, "project");
  assert.throws(() => history.dismiss(first, "never"));
  record("/b", "three", "four");
  assert.equal(suggestions()[0].level, "project");
  record("/c", "five");
  history.dismiss(suggestions("/b")[0], "later");
  record(project, "six");
  advance(month - 1);
  assert.deepEqual(suggestions(), []);
  advance(1);
  assert.equal(suggestions()[0].level, "global");
  history.dismiss(suggestions()[0], "never");
  advance(10 * month);
  record("/d", "seven", "eight", "nine");
  assert.deepEqual(suggestions("/d"), []);
  assert.deepEqual(suggestions(), []);
});

test("project acceptance permits later global promotion; accepting global locally only hides it here", t => {
  const { history, file, record, suggestions } = fixture(t);
  record(project, "one", "two", "three");
  const [local] = suggestions();
  history.dismiss(local, "accepted");
  record(project, "four");
  assert.deepEqual(suggestions(), []);
  record("/b", "one");
  record("/c", "two");
  history.dismiss(local, "accepted");
  const [global] = suggestions();
  assert.equal(global.level, "global");
  history.dismiss(global, "accepted", "project");
  assert.deepEqual(suggestions(), []);
  const [other] = suggestions("/b");
  assert.equal(other.level, "global");
  history.dismiss(other, "accepted", "global");
  history.dismiss(other, "accepted", "global");
  record("/c", "three", "four");
  assert.deepEqual(new RuleHistory(file).suggestions("/c", model), []);
});

test("a local snooze or refusal also applies to later global offers in that project alone", t => {
  const { history, record, suggestions, advance } = fixture(t);
  record(project, "one", "two", "three");
  history.dismiss(suggestions()[0], "never");
  record("/b", "one", "two", "three");
  history.dismiss(suggestions("/b")[0], "later");
  record("/c", "four");
  advance(month - 1);
  assert.deepEqual(suggestions(), []);
  assert.deepEqual(suggestions("/b"), []);
  assert.equal(suggestions("/c")[0].level, "global");
  advance(1);
  assert.equal(suggestions("/b")[0].level, "global");
  assert.deepEqual(suggestions(), []);
});

test("never is project-specific, while an explicit global acceptance retires both levels everywhere", t => {
  const { history, record, suggestions, advance } = fixture(t);
  record(project, "one", "two", "three");
  history.dismiss(suggestions()[0], "never");
  advance(10 * month);
  record("/b", "one", "two", "three");
  assert.deepEqual(suggestions(), []);
  const [other] = suggestions("/b");
  assert.equal(other.level, "project");
  history.dismiss(other, "accepted", "global");
  record("/c", "one", "two", "three");
  assert.deepEqual(suggestions("/c"), []);
  assert.deepEqual(suggestions("/b"), []);
});

test("stale, changed and invalid actions cannot suppress a different suggestion", t => {
  const { history, file, record, suggestions } = fixture(t);
  record(project, "one", "two", "three");
  const [local] = suggestions();
  record("/b", "one");
  record("/c", "two");
  const [global] = suggestions();
  const before = readFileSync(file, "utf8");
  for (const invalid of [local, { ...global, key: "__proto__" }, { ...global, project: "/b" },
    { ...global, count: 9 }, { ...global, activity: "read-files" }, { ...global, level: "project" as const }]) {
    assert.throws(() => history.dismiss(invalid, "never"));
  }
  assert.throws(() => history.dismiss(global, "unexpected" as "later"));
  assert.throws(() => history.dismiss(global, "accepted", "unexpected" as "global"));
  assert.equal(readFileSync(file, "utf8"), before);
  assert.deepEqual(suggestions(), [global]);
});

test("review hints expose only the eight most recently recorded distinct slugs for the exact scope and model", t => {
  const { history, file } = fixture(t);
  const actions = ["list-images", "read-logs", "list-tasks", "check-health", "inspect-config", "inspect-mounts",
    "list-volumes", "list-networks", "list-services"];
  for (const activity of actions) history.record({ ...input, activity }, "one");
  history.record({ ...input, project: "/b", activity: "list-images" }, "two");
  history.record({ ...input, model: "@tiny", activity: "read-files" }, "two");
  history.record({ ...input, scope: "ssh host", activity: "list-files" }, "two");
  assert.deepEqual(new RuleHistory(file).activities(scope, model), [
    "list-images", "list-services", "list-networks", "list-volumes", "inspect-mounts", "inspect-config",
    "check-health", "list-tasks",
  ]);
});

test("persistence hashes identities and keeps one aggregate, not source fields or a grant log", t => {
  const { history, file, suggestions } = fixture(t);
  const extra = { ...input, command: "docker logs confidential", cwd: "/secret/path", proposedRule: "private prose" };
  history.record(extra, "personal-session");
  const first = readFileSync(file, "utf8");
  assert.doesNotMatch(first, /workspace|personal-session|confidential|secret|private prose|proposedRule|command|cwd/);
  for (let i = 0; i < 10; i++) history.record(extra, "personal-session");
  assert.ok(readFileSync(file, "utf8").length <= first.length + 1);
  assert.deepEqual(suggestions(), []);
  history.record(extra, "__proto__");
  assert.equal(suggestions()[0].count, 12);
});

test("history accepts model selectors containing a provider token word or a tilde", t => {
  const { history } = fixture(t);
  for (const selector of ["alibaba-token-plan/deepseek-v4-pro", "kilo/~anthropic/claude-fable-latest"]) {
    history.record({ ...input, model: selector }, "one");
    assert.deepEqual(history.activities(scope, selector), [input.activity]);
  }
});

test("reject free-form labels, likely credentials and nonliteral scopes before writing history", t => {
  const { history, file } = fixture(t);
  assert.ok(validActivity("read-container-logs"));
  assert.ok(validActivity("list-files"));
  assert.ok(validActivity("check-state-of-all-running-containers"));
  for (const value of [null, [], "read", "READ-files", "read-files\n", "read--logs", "read-logs-abc1", "read-følder",
    "read-logs-from-all-local-docker-containers", "read /etc/passwd", "sk-live-secret", "read-api-key",
    "read-passwords", "read-token", "read-" + "x".repeat(60)]) {
    assert.equal(validActivity(value), false, String(value));
  }
  for (const invalid of [
    { project: "relative" }, { model: "@tiny\nleak" }, { model: "sk-live-abcdef" }, { activity: "read-credentials" },
    ...["git status", "docker;id", "ssh", "ssh $HOST", "ssh -p 65536 host", "ssh -o ProxyCommand=bad host",
      "ssh -l alice bob@host", "ssh user:password@host", "ssh user@host uptime", "ssh host\n", "sk-live-abcdef",
      "ssh sk-live-abcdef@host"].map(scope => ({ scope })),
  ]) assert.throws(() => history.record({ ...input, ...invalid }, "one"));
  assert.throws(() => history.record(input, ""));
  assert.equal(existsSync(file), false);
});

test("malformed data, unexpected keys and competing writers never get overwritten", t => {
  const { history, file, record, suggestions } = fixture(t);
  record(project, "one", "two", "three");
  const [local] = suggestions();
  const before = readFileSync(file, "utf8");
  writeFileSync(`${file}.lock`, "busy");
  assert.throws(() => history.dismiss(local, "never"));
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal(readFileSync(`${file}.lock`, "utf8"), "busy");
  rmSync(`${file}.lock`);
  for (const raw of ["{", "null", "{}", before.replace("{", '{"__proto__":{},'),
    before.replace(input.activity, "read-secret"), before.replace(scope, "ssh host id"),
    ...["delete-logs", "read-secret", "inspect-container-logs"].map(alias =>
      before.replace('"projects":', `"aliases":["${alias}"],"projects":`)),
    before.replace(/"[a-f0-9]{64}"/, '"constructor"'),
    before.replace(/("[a-f0-9]{64}":\s*)1/, "$10"), before.replace(/("[a-f0-9]{64}":\s*)1/, "$1-5")]) {
    writeFileSync(file, raw);
    assert.throws(() => history.activities(scope, model));
    assert.throws(() => suggestions());
    assert.throws(() => record(project, "four"));
    assert.throws(() => history.dismiss(local, "accepted"));
    assert.equal(readFileSync(file, "utf8"), raw);
    assert.equal(existsSync(`${file}.lock`), false);
  }
});
