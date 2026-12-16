import { shellWords } from "../analysis/shell/syntax";
import { analyzeCommand } from "../analysis/shell/analyze";
import type { DangerAnalysis } from "../types";

const WRAPPERS: Record<string, true> = {
  sudo: true, doas: true, su: true, runuser: true, chroot: true, nsenter: true, unshare: true,
  env: true, command: true, builtin: true, exec: true, eval: true, source: true, trap: true, fc: true,
  xargs: true, parallel: true, timeout: true, time: true, nice: true, nohup: true, setsid: true,
  "-exec": true, "-execdir": true, "-ok": true, "-okdir": true,
  watch: true, busybox: true, ssh: true, sshpass: true, "ssh-agent": true,
  sh: true, bash: true, rbash: true, dash: true, ash: true, zsh: true, mksh: true,
  csh: true, tcsh: true, fish: true, pwsh: true, powershell: true,
  nodejs: true, bun: true, deno: true, ruby: true, perl: true, php: true, lua: true,
  tclsh: true, expect: true, osascript: true,
};

function program(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1).toLowerCase().replace(/\.exe$/, "");
}

// Accept only literal words and whole-word quotes. Never guess what an
// expansion, escape, or concatenated quote would pass to the next shell.
function staticWords(command: string): string[] | undefined {
  if (/[^\w@%+:,./= '"\t-]/.test(command)) return;
  const words = shellWords(command);
  if (!words || !/^(?:\/(?:[\w.+-]+\/)*)?\w[\w.+-]*$/.test(words[0])) return;
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (!/['"]/.test(word)) continue;
    if (!/^(?:'[^']*'|"[^"]*")$/.test(word)) return;
    words[i] = word.slice(1, -1);
  }
  return words;
}

function directCommand(words: string[]): boolean {
  for (const word of words) {
    const name = program(word);
    if (WRAPPERS[name] === true || /^(?:python|pypy|node|ksh)[\d.]*$/.test(name)) return false;
  }
  return true;
}

/** A scope only selects candidates. Mandatory remote operations take precedence. */
export function inspectCommand(command: string): { scope?: string; critical?: DangerAnalysis } | undefined {
  const words = staticWords(command);
  if (!words) return;
  if (program(words[0]) !== "ssh") return directCommand(words) ? { scope: words[0] } : undefined;

  let i = 1;
  let port = false;
  let login = false;
  while (words[i]?.startsWith("-")) {
    const option = words[i++];
    const value = option.slice(2) || words[i++];
    if (!value) return;
    if (option.startsWith("-p")) {
      if (port || !/^[1-9]\d{0,4}$/.test(value) || Number(value) > 65535) return;
      port = true;
    } else if (option.startsWith("-l")) {
      if (login || !/^\w[\w.-]*$/.test(value)) return;
      login = true;
    } else return;
  }
  const target = words[i++];
  if (!target || !/^(?:\w[\w.-]*@)?\w[\w.-]*$/.test(target) || (login && target.includes("@"))) return;
  if (!words[i]) return;

  // SSH joins its remaining arguments with spaces and the remote shell parses them again.
  const source = i === words.length - 1 ? words[i] : words.slice(i).join(" ");
  const remote = staticWords(source);
  if (!remote) return;
  // A local workspace or temp directory says nothing about the remote machine.
  const risk = analyzeCommand(source, "/", "", "remote");
  if (risk.requiresUserApproval) return { critical: risk };
  if (directCommand(remote)) return { scope: words.slice(0, i).join(" ") };
}
