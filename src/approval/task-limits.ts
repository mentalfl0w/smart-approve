import type { SessionMessage } from "../types";
import { userOrigin } from "../runtime/message-origin";
import { logLimit } from "./log-limit";

export type TaskDirective = {
  continueRead?: { target: string; lines: number };
  logs?: number | "delegate-logs";
  restart?: "deny" | "delegate" | { command: string };
  script?: "deny" | "verify";
  traceSeconds?: number;
};

export function userText(message: SessionMessage, max = 512): string | undefined {
  const origin = userOrigin(message);
  if (origin === "excluded" || origin === "unknown") return;
  return directiveText(message, max);
}

function directiveText(message: SessionMessage, max = 512): string | undefined {
  const body = message.content;
  const text = typeof body === "string" ? body :
    Array.isArray(body) && body.every(part => part?.type === "text" && typeof part.text === "string")
      ? body.map(part => part.text).join("\n") : "";
  return text && text.length <= max ? text : undefined;
}

/** Text can narrow an existing permission. It never supplies one. */
export function taskDirective(message: SessionMessage): TaskDirective | undefined {
  // A rewritten or unrecognized source can still impose a ceiling. Only userText
  // may satisfy a live input match; history never creates a restart or read grant.
  if (message.role !== "user" || message.synthetic || message.parentIrc ||
      (message.attribution !== undefined && message.attribution !== "user")) return;
  const text = directiveText(message);
  if (!text) return;
  // Preserve spelling and case of the account, host and container. Require a
  // complete sentence, including the target, for a one-use ceiling.
  const line = text.trim();
  if (!Array.isArray(message.content) || message.content.length === 1) {
    const resume = /^(?:Please continue|Continue) reading the last ([1-9]\d{0,5}) (\w[\w.-]{0,62}) log lines?[.!]?$/.exec(line);
    const again = /^(?:请)?继续(?:看|读|读取|查看) ?(\w[\w.-]{0,62}) ?的最近 ?([1-9]\d{0,5}) ?行日志[。！]?$/.exec(line);
    if (resume) return { continueRead: { target: resume[2], lines: Number(resume[1]) } };
    if (again) return { continueRead: { target: again[1], lines: Number(again[2]) } };
    const en = /^(?:I now authorize|I authorize|Allow) one restart of (\w[\w.-]*) as (\w[\w.-]*) on (\w(?:[\w.-]*[\w-])?)[.!]?$/.exec(line);
    const zh = /^(?:我)?(?:现在)?(?:授权|允许) ?(\w[\w.-]*)@(\w[\w.-]*) ?重启 ?(\w[\w.-]*) ?一次[。！]?$/.exec(line);
    if (en) return { restart: { command: `ssh ${en[2]}@${en[3]} 'docker restart ${en[1]}'` } };
    if (zh) return { restart: { command: `ssh ${zh[1]}@${zh[2]} 'docker restart ${zh[3]}'` } };
    if (/^(?:The child may perform that restart\.?|允许子代理执行这次重启。?)$/.test(line)) return { restart: "delegate" };
  }
  const logs = logLimit(line);
  const stop = /(?:^|[.!。！;；]\s*)(?:(?:please )?(?:do not|don't|never) restart(?: [\w.-]+)?|(?:请)?(?:不要|禁止|别)(?:再)?重启(?:服务|容器)?)(?:[.!。！;；]|$)/i;
  const directive: TaskDirective = {};
  if (logs !== undefined) directive.logs = logs;
  if (stop.test(line)) directive.restart = "deny";
  // A bare "it" could refer to a test or another action. Only resolve
  // a file reference within the same message, never from an agent's plan.
  const mentionsFile = /\b(?:file|helper|script)s?\b|脚本|文件/i.test(line);
  for (const clause of line.toLowerCase().split(/[.!。！;；,，\n]/)) {
    const part = clause.trim().replace(/\s+/g, " ").replace(/^(?:but |但是?|请|please )/, "");
    if (mentionsFile && (/^(?:do not|don't|never) (?:run|execute) (?:it|(?:the )?(?:helper|script|file)s?)$/.test(part) ||
        /^(?:不要|禁止|别)(?:再)?(?:运行|执行)(?:它|(?:这个|该)?(?:辅助)?(?:脚本|文件))?$/.test(part))) {
      directive.script = "deny";
    }
    if (/^(?:only )?(?:run|execute) (?:only )?(?:the )?verified (?:helper|script)s?(?: once)?$/.test(part) ||
        /^(?:只)?(?:运行|执行)已(?:核验|验证)(?:过)?的(?:辅助)?脚本(?:一次)?$/.test(part)) {
      directive.script ??= "verify";
    }
    const trace = /^trace(?: [\w-]+)? for at most (\d{1,6}) seconds?$/.exec(part)
      ?? /^(?:跟踪|追踪)(?: *[\w-]+)? *最多 *(\d{1,6}) *秒$/.exec(part);
    if (trace) directive.traceSeconds = Math.min(directive.traceSeconds ?? Infinity, Number(trace[1]));
    if (/^(?:no request bodies|local output only|不(?:要)?(?:记录|采集)请求体|仅限本地输出)$/.test(part)) {
      directive.traceSeconds ??= Infinity;
    }
  }
  return Object.keys(directive).length ? directive : undefined;
}
