import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'bun:test';
import { SessionLifetimes } from '../runtime/session';
import { testBranch } from '../testing/host';
import { BashToolGate } from '../tools/bash-tool';
import { makeHarness } from '../tools/gate-harness';
import type { RiskAnalysis } from '../types';

const input = {command:'cat probe.txt'};
const ordinary: RiskAnalysis = {risk:'low',authorization:'in_scope'};
const ask: RiskAnalysis = {risk:'low',authorization:'confirmation_required'};

function trial(folder: string) {
  const h = makeHarness({mode:'interactive',reviewAll:true});
  const branch = testBranch();
  branch.append();
  h.ctx.cwd = folder;
  h.ctx.sessionManager = {...branch,getSessionId:()=> 'turn-consent',getBranch:()=> [{role:'user',content:'Read the probe.'}]};
  h.ctx.hasPendingMessages = ()=>false;
  h.deps.explicitConsentReview = true;
  h.deps.lifetimes = new SessionLifetimes();
  h.deps.contextGatherer = {gather:()=>['Read the probe.']};
  let decision = ordinary;
  h.deps.modelInvoker.analyze = async () => { h.calls.analyze++; return decision; };
  const menus: string[][] = [];
  h.ctx.ui.select = async (_title, options) => { menus.push(options); return h.deps.t.turnConsentAllow; };
  const gate = new BashToolGate(h.deps);
  return {h,branch,menus,decide:(value:RiskAnalysis)=>{decision=value;},async call(params=input) {
    let save: (()=>void)|undefined;
    const outcome = await gate.authorize(params,undefined,h.ctx, 'tool', publish=>{save=publish;});
    return {outcome,publish:()=>save?.()};
  }};
}

function fileTrial() {
  const folder=realpathSync(mkdtempSync(join(tmpdir(),'sa-turn-consent-')));
  writeFileSync(join(folder,'probe.txt'),'test');
  writeFileSync(join(folder,'other.txt'),'other');
  return {folder,...trial(folder),close:()=>rmSync(folder,{recursive:true,force:true})};
}

test('turn approval reuses only after a successful result, and never writes durable grants', async () => {
  const f=fileTrial();
  try {
    const first=await f.call();
    assert.ok(first.outcome.allowed);
    assert.equal(first.outcome.commit?.(),undefined);
    const follower=await f.call();
    assert.ok(follower.outcome.allowed);
    assert.equal(follower.outcome.commit?.(),undefined);
    assert.equal(f.h.calls.analyze,2);
    first.publish();
    f.branch.append('toolResult');
    const repeat=await f.call();
    assert.ok(repeat.outcome.allowed);
    assert.equal(repeat.outcome.commit?.(),undefined);
    assert.equal(f.h.calls.analyze,2);
    assert.equal(f.menus.length,2);
    assert.ok(f.menus[0].includes(f.h.deps.t.turnConsentAllow));
    assert.deepEqual([f.h.calls.session,f.h.calls.permanent],[[],[]]);
    const other=await f.call({command:'cat other.txt'});
    assert.ok(other.outcome.allowed);
    other.outcome.commit?.();
    assert.equal(f.h.calls.analyze,3);
  } finally { f.close(); }
});

test('a newer user turn or pending input invalidates both a receipt and a reuse waiting for commit', async () => {
  for (const change of ['delivery','history','queued'] as const) {
    const f=fileTrial();
    try {
      const first=await f.call();
      assert.ok(first.outcome.allowed);
      first.outcome.commit?.(); first.publish();
      const reuse=await f.call();
      assert.ok(reuse.outcome.allowed);
      if (change==='queued') f.h.ctx.hasPendingMessages=()=>true;
      else f.branch.append();
      if (change==='delivery') f.h.deps.lifetimes?.delivered('turn-consent');
      assert.ok(reuse.outcome.commit?.());
      f.h.ctx.hasPendingMessages=()=>false;
      f.decide(ask);
      let confirmations=0;
      f.h.ctx.ui.confirm=async ()=>{confirmations++;return false;};
      assert.equal((await f.call()).outcome.allowed,false);
      assert.equal(confirmations,1);
      assert.equal(f.menus.length,1);
    } finally { f.close(); }
  }
});

test('a successful result received while input is queued cannot publish a reusable receipt', async () => {
  const f=fileTrial();
  try {
    const first=await f.call();
    assert.ok(first.outcome.allowed);
    assert.equal(first.outcome.commit?.(),undefined);
    f.h.ctx.hasPendingMessages=()=>true;
    first.publish();
    f.h.ctx.hasPendingMessages=()=>false;
    f.decide(ask);
    f.h.ctx.ui.confirm=async ()=>false;
    assert.equal((await f.call()).outcome.allowed,false);
    assert.equal(f.h.calls.analyze,2);
    assert.equal(f.menus.length,1);
  } finally { f.close(); }
});

test('once-only and an altered file never create or extend reuse', async () => {
  const f=fileTrial();
  try {
    const choose=f.h.ctx.ui.select!;
    f.h.ctx.ui.select=async ()=>f.h.deps.t.onceAllow;
    const once=await f.call();
    assert.ok(once.outcome.allowed);
    once.outcome.commit?.(); once.publish();
    f.h.ctx.ui.select=choose;
    const scoped=await f.call();
    assert.equal(f.h.calls.analyze,2);
    assert.ok(scoped.outcome.allowed);
    scoped.outcome.commit?.(); scoped.publish();
    writeFileSync(join(f.folder,'probe.txt'),'changed content');
    const changed=await f.call();
    assert.ok(changed.outcome.allowed);
    changed.outcome.commit?.();
    assert.equal(f.h.calls.analyze,3);
  } finally { f.close(); }
});

test('a restrictive verdict fences off a concurrent successful receipt publication', async () => {
  const f=fileTrial();
  try {
    const first=await f.call();
    assert.ok(first.outcome.allowed);
    first.outcome.commit?.();
    f.decide({risk:'low',authorization:'prohibited'});
    assert.equal((await f.call()).outcome.allowed,false);
    first.publish();
    f.decide(ask);
    f.h.ctx.ui.confirm=async ()=>false;
    assert.equal((await f.call()).outcome.allowed,false);
    assert.equal(f.h.calls.analyze,3);
    assert.equal(f.menus.length,1);
  } finally { f.close(); }
});
