import { test } from "node:test";
import assert from "node:assert/strict";
import { inspectCommand } from "./semantic-scope";

function semanticScope(command: string) {
  return inspectCommand(command)?.scope;
}

test("simple commands share a scope only for the same executable", () => {
  assert.equal(semanticScope("git status"), "git");
  assert.equal(semanticScope("git log --grep 'two words'"), "git");
  assert.equal(semanticScope("/usr/bin/git status"), "/usr/bin/git");
  assert.equal(semanticScope("docker ps --all"), "docker");
});

test("SSH scopes bind the literal destination and connection options, not the reviewed action", () => {
  assert.equal(semanticScope("ssh host uptime"), "ssh host");
  assert.equal(semanticScope("ssh user@host 'docker ps'"), "ssh user@host");
  assert.equal(semanticScope('ssh user@host "docker logs app"'), "ssh user@host");
  for (const connection of [
    "ssh admin@host", "ssh user@other", "ssh -p 2222 user@host", "ssh -p 22 user@host",
    "ssh -l alice -p 2222 host", "ssh -l bob -p 2222 host", "ssh -p2222 -lalice host",
    "/usr/bin/ssh user@host",
  ]) {
    assert.equal(semanticScope(`${connection} docker ps`), connection);
  }
});

test("dynamic or compound commands have no scope locally or on the remote shell", () => {
  for (const command of [
    "", " ", "FOO=1 git status", "$tool status", "echo $HOME", "echo $(id)", "echo `id`",
    "cat *.txt", "cat ~/notes", "echo {a,b}", "cat <(id)", "cat < file", "echo hi > out",
    "id; pwd", "id && pwd", "id | cat", "id &", "id\npwd", "id # comment", "echo \"open",
    "sudo id", "env git status", "timeout 1 id", "command git status", "xargs id", "eval id",
    "bash -lc id", "/bin/sh -c id", "b\"\"ash -c id", "docker exec app sh -c id",
    "find . -exec id +", "chroot /tmp id", "ksh93 -c id", "sshpass ssh host id",
  ]) {
    assert.equal(semanticScope(command), undefined, command);
    assert.equal(semanticScope(`ssh host '${command}'`), undefined, `remote: ${command}`);
  }
});

test("interactive SSH, ambiguous destinations, nested SSH and unbound options fail closed", () => {
  for (const command of [
    "ssh", "ssh host", "ssh host ''", "ssh host '   '", "ssh $host uptime", "ssh user@ uptime",
    "ssh a@b@c id", "ssh 'host other' id", "ssh ssh://host:2222 id", "ssh host ssh other id",
    "ssh -p 0 host id", "ssh -p 65536 host id", "ssh -p abc host id", "ssh -p 22 -p 23 host id",
    "ssh -l alice bob@host id", "ssh -l alice -l bob host id", "ssh host -p 2222 id",
    "ssh -t host id", "ssh -A host id", "ssh -L 8000:db:80 host id", "ssh -J jump host id",
    "ssh -F config host id", "ssh -o HostName=other host id", "ssh host 'echo ok' '&& id'",
  ]) assert.equal(semanticScope(command), undefined, command);
});
