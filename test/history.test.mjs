import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const collector=fileURLToPath(new URL('../history/collect.py',import.meta.url));
const python=process.env.FACTORY_PYTHON||'python3';
const stamp='2026-01-05T12:00:00Z';
function root(){return mkdtempSync(join(tmpdir(),'factory-history-collector-test-'));}
function jsonl(file,rows){mkdirSync(join(file,'..'),{recursive:true});writeFileSync(file,rows.map(v=>JSON.stringify(v)).join('\n')+'\n');}
function collect(base,extra=[]){const args=[collector,'--out',join(base,'output'),'--no-default-sources','--no-default-skills','--since','2026-01-01T00:00:00Z','--until','2026-02-01T00:00:00Z',...extra];execFileSync(python,args,{stdio:'pipe'});return JSON.parse(readFileSync(join(base,'output/history-input.json'),'utf8'));}
const meta=id=>({type:'session_meta',timestamp:stamp,payload:{id,cwd:'/fixture/project'}});
const message=(role,text,time=stamp)=>({type:'response_item',timestamp:time,payload:{type:'message',role,content:[{type:role==='user'?'input_text':'output_text',text}]}});
test('history merges live/archive copies, pairs duplicate harness representations, and excludes tool payloads',()=>{
 const b=root();try{
  const rows=[meta('fixture-parent'),message('user','Review the fixture request.'),{type:'event_msg',timestamp:stamp,payload:{type:'user_message',message:'Review the fixture request.'}},
   {type:'response_item',timestamp:stamp,payload:{type:'function_call_output',output:'RAW TOOL PAYLOAD MUST NOT APPEAR'}},message('assistant','The fixture is complete.')];
  jsonl(join(b,'live/session.jsonl'),rows);jsonl(join(b,'archive/copy.jsonl'),rows);
  const v=collect(b,['--codex-root',join(b,'live'),'--codex-root',join(b,'archive')]);
  assert.equal(v.conversations.length,1);assert.equal(v.conversations[0].events.length,2);assert.equal(v.inventory.duplicateFilesCollapsed,1);
  assert.ok(!JSON.stringify(v).includes('RAW TOOL PAYLOAD'));assert.equal(v.inventory.coverageComplete,true);
 }finally{rmSync(b,{recursive:true,force:true});}
});
test('history withholds credential-shaped messages and adjacent context without modifying originals',()=>{
 const b=root();try{
  const credential='sk-'+'a'.repeat(28),file=join(b,'source/session.jsonl');
  jsonl(file,[meta('privacy-parent'),message('user','Initial request.'),message('assistant','Before secret.', '2026-01-05T12:00:01Z'),message('user','Use this API key: '+credential,'2026-01-05T12:00:02Z'),message('assistant','After secret.','2026-01-05T12:00:03Z'),message('user','Continue safely.','2026-01-05T12:00:04Z'),message('assistant','Finished.','2026-01-05T12:00:05Z')]);
  const original=readFileSync(file,'utf8'),v=collect(b,['--codex-root',join(b,'source')]);
  assert.equal(v.inventory.withheldMessages,3);assert.ok(!JSON.stringify(v).includes(credential));assert.equal(readFileSync(file,'utf8'),original);
  assert.equal(v.conversations[0].events.filter(e=>!e.withheld).length,3);
 }finally{rmSync(b,{recursive:true,force:true});}
});
test('history distinguishes child sessions and operator-classified validation requests',()=>{
 const b=root();try{
  jsonl(join(b,'codex/parent.jsonl'),[meta('parent'),message('user','Operator fixture probe'),message('assistant','Done.')]);
  jsonl(join(b,'claude/subagents/child.jsonl'),[{type:'user',timestamp:stamp,sessionId:'child',isSidechain:true,message:{role:'user',content:[{type:'text',text:'Inspect a fixture.'}]}},{type:'assistant',timestamp:stamp,sessionId:'child',isSidechain:true,message:{role:'assistant',content:[{type:'text',text:'Inspected.'}]}}]);
  const v=collect(b,['--codex-root',join(b,'codex'),'--claude-root',join(b,'claude'),'--probe-request','Operator fixture probe']);
  assert.deepEqual(v.conversations.map(c=>c.cohort).sort(),['child','validation-probe']);
 }finally{rmSync(b,{recursive:true,force:true});}
});
test('history errors and skipped symlinks are explicit coverage gaps; no partial grading claim',()=>{
 const b=root();try{
  mkdirSync(join(b,'source'));writeFileSync(join(b,'source/invalid.jsonl'),'{broken');
  const p=spawnSync(python,[collector,'--out',join(b,'output'),'--no-default-sources','--no-default-skills','--codex-root',join(b,'source')],{encoding:'utf8'});
  assert.equal(p.status,2);const v=JSON.parse(readFileSync(join(b,'output/history-input.json'),'utf8'));assert.equal(v.inventory.coverageComplete,false);assert.equal(v.inventory.readErrors.length,1);
  symlinkSync(join(b,'source/invalid.jsonl'),join(b,'source/link.jsonl'));
  const p2=spawnSync(python,[collector,'--out',join(b,'symlink-output'),'--no-default-sources','--no-default-skills','--codex-root',join(b,'source')],{encoding:'utf8'});
  assert.equal(p2.status,2);const v2=JSON.parse(readFileSync(join(b,'symlink-output/history-input.json'),'utf8'));
  assert.equal(v2.inventory.skippedSymlinkFiles.length,1);assert.equal(v2.inventory.coverageComplete,false);
 }finally{rmSync(b,{recursive:true,force:true});}
});
test('history rejects repository output and invalid windows before reading private sources',()=>{
 const b=root();try{
  mkdirSync(join(b,'repository/.git'),{recursive:true});
  const p=spawnSync(python,[collector,'--out',join(b,'repository/output'),'--no-default-sources','--no-default-skills'],{encoding:'utf8'});
  assert.equal(p.status,2);assert.match(p.stdout,/outside a Git worktree/);
  const p2=spawnSync(python,[collector,'--out',join(b,'invalid-window'),'--until','invalid','--no-default-sources','--no-default-skills'],{encoding:'utf8'});
  assert.equal(p2.status,2);assert.match(p2.stdout,/valid ISO date/);
 }finally{rmSync(b,{recursive:true,force:true});}
});

test('paired harness duplicates do not erase a second real repeated request',()=>{
 const b=root();try{
  jsonl(join(b,'source/session.jsonl'),[meta('repeat-fixture'),message('user','Continue.'),{type:'event_msg',timestamp:stamp,payload:{type:'user_message',message:'Continue.'}},
   {type:'event_msg',timestamp:'2026-01-05T12:00:02Z',payload:{type:'user_message',message:'Continue.'}},message('assistant','Done.','2026-01-05T12:00:03Z')]);
  const v=collect(b,['--codex-root',join(b,'source')]);assert.equal(v.conversations[0].events.filter(e=>e.role==='user').length,2);
 }finally{rmSync(b,{recursive:true,force:true});}
});
test('default discovery follows the fork owner custom harness homes for sessions and instructions',()=>{
 const b=root();try{
  const home=join(b,'home'),codex=join(b,'custom-codex'),claude=join(b,'custom-claude');mkdirSync(home);
  jsonl(join(codex,'sessions/session.jsonl'),[meta('custom-home'),message('user','Review custom-home fixture.'),message('assistant','Reviewed.')]);
  mkdirSync(join(codex,'skills/custom'),{recursive:true});writeFileSync(join(codex,'skills/custom/SKILL.md'),'---\nname: custom\ndescription: Custom fixture instructions\n---\nCheck the fixture.\n');
  writeFileSync(join(codex,'AGENTS.md'),'Custom fixture guidance.');
  const p=spawnSync(python,[collector,'--out',join(b,'output'),'--since','2026-01-01','--until','2026-02-01'],{encoding:'utf8',env:{...process.env,HOME:home,CODEX_HOME:codex,CLAUDE_CONFIG_DIR:claude}});
  assert.equal(p.status,0,p.stdout);const v=JSON.parse(readFileSync(join(b,'output/history-input.json'),'utf8'));
  assert.equal(v.conversations.length,1);assert.equal(v.skills[0].name,'custom');assert.equal(v.skills[0].global,true);
  assert.equal(v.guidance[0].content,'Custom fixture guidance.');assert.equal(v.inventory.window.since,'2026-01-01T00:00:00+00:00');
 }finally{rmSync(b,{recursive:true,force:true});}
});
test('explicit credential files cannot become instruction snapshots',()=>{
 const b=root();try{
  mkdirSync(join(b,'.secrets'));writeFileSync(join(b,'.secrets/guidance.md'),'Sensitive fixture file.');
  const p=spawnSync(python,[collector,'--out',join(b,'output'),'--no-default-sources','--no-default-skills','--guidance',join(b,'.secrets/guidance.md')],{encoding:'utf8'});
  assert.equal(p.status,2);assert.match(p.stdout,/Credential locations/);assert.ok(!p.stdout.includes('Sensitive fixture file'));
 }finally{rmSync(b,{recursive:true,force:true});}
});
