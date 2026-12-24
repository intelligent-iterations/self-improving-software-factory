'use strict';
(() => {
  const D = JSON.parse(document.getElementById('report-data').textContent);
  const $ = s => document.querySelector(s);
  const $$ = s => [...document.querySelectorAll(s)];
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const num = n => Number(n).toLocaleString('en-US');
  const pct = n => n === null || n === undefined ? '—' : Math.round(n * 100);
  const labels = {efficiency:'Efficiency', verbosity:'Concision', compliance:'Request compliance', codeQuality:'Code quality'};
  const cohortNames = {parent:'Parent work',child:'Child sessions','validation-probe':'Validation probes'};
  const sessionMap = new Map(D.sessions.map(s => [s.id, s]));
  const names = Object.keys(labels);
  const date = v => new Date(v).toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric',timeZone:'UTC'});
  const shortDate = v => new Date(v).toLocaleDateString('en-US',{month:'short',day:'numeric',timeZone:'UTC'});
  const scorePill = v => `<span class="score-pill ${v === null ? '' : v >= .8 ? 'good' : v <= D.failureThreshold ? 'low' : ''}">${pct(v)}</span>`;
  let currentTab = 'overview', currentCohort = 'parent', page = 0, filtered = [];
  const PAGE_SIZE = 20;
  let previousFocus;

  function go(tab, scroll = true) {
    if (!['overview','conversations','skills','method'].includes(tab)) return;
    currentTab = tab;
    for (const button of $$('.tabs [data-tab]')) {
      const selected = button.dataset.tab === tab;
      button.setAttribute('aria-selected', String(selected));
      button.tabIndex = selected ? 0 : -1;
    }
    for (const section of $$('main > section')) section.hidden = section.id !== tab;
    const panel = document.getElementById(tab);
    panel.classList.remove('page-enter');
    void panel.offsetWidth;
    panel.classList.add('page-enter');
    if (scroll) window.scrollTo({top:0,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant':'smooth'});
  }

  function renderScores(cohort) {
    currentCohort = cohort;
    const c = D.cohorts[cohort], coverage = c.criterionCoverage;
    $('#headline-score').textContent = pct(c.criteria.compliance);
    $('#headline-caption').textContent = `${num(coverage.compliance.graded)} conversations with a compliance grade`;
    $('#cohort-caption').textContent = `${num(c.sessions)} ${cohortNames[cohort].toLowerCase()} · ${num(c.failed)} flagged for review`;
    for (const b of $$('[data-cohort]')) b.setAttribute('aria-pressed', String(b.dataset.cohort === cohort));
    const definitions = {efficiency:'Time and avoidable work', verbosity:'Useful detail, less noise', compliance:'Following the observable request', codeQuality:'Change artifacts excluded'};
    $('#score-bars').innerHTML = names.map(k => {
      const value = c.criteria[k], unknown = value === null;
      return `<div class="metric"><div class="metric-head"><span>${labels[k]}</span><strong class="${unknown?'metric-na':''}">${unknown?'N/A':pct(value)}</strong></div><div class="metric-track ${unknown?'na-track':''}" ${unknown?'':`role="meter" aria-label="${labels[k]} raw score" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct(value)}"`}><div class="metric-fill" style="width:${unknown?0:Math.max(0,Math.min(100,value*100))}%"></div></div><div class="metric-note">${unknown?definitions[k]:`${num(coverage[k].graded)} graded · ${definitions[k]}`}</div></div>`;
    }).join('');
  }

  function renderOverview() {
    const reviewed=D.analysis.decisions.filter(d=>d.proof).length, proposed=D.proposals.length;
    const stats=[
      [D.coverage.scoredConversations,'Conversations graded',`${num(D.coverage.fullyWithheldConversations)} entirely privacy-withheld`,'↗'],
      [D.cohorts.parent.sessions,'Parent work conversations','Child sessions and probes separate','⌘'],
      [D.cohorts.parent.failed,'Parent conversations flagged',`Any applicable segment score ≤${D.failureThreshold}`,'↳'],
      [proposed,'Instruction edit drafts',`${num(reviewed)} candidate skills reviewed`,'+']
    ];
    $('#overview-stats').innerHTML=stats.map(([value,label,sub,glyph])=>`<div class="stat"><div class="stat-top"><strong class="stat-number">${num(value)}</strong><span class="stat-glyph" aria-hidden="true">${glyph}</span></div><div class="stat-label">${esc(label)}</div><div class="stat-sub">${esc(sub)}</div></div>`).join('');
    $('#findings').innerHTML=D.analysis.findings.map((f,i)=>`<article class="finding"><div class="finding-top"><span class="finding-icon" aria-hidden="true">${i===0?'↻':'≋'}</span><span class="finding-category">${esc(f.classification||'EVIDENCE REVIEW')}</span></div><h3>${esc(f.title)}</h3><p>${esc(f.description)}</p><div class="finding-action"><strong>Next move</strong> · ${esc(f.action)}</div><button class="inline-link" data-finding="${i}">View ${f.evidence.length} cited moments <span aria-hidden="true">↗</span></button></article>`).join('');
    $('#findings-title').textContent=D.analysis.findings.length?'Findings grounded in your conversations.':D.status==='complete'?'No recurring instruction gap established.':'Scoring and instruction review in progress.';
    $('#verdict-title').textContent=proposed?'Instruction drafts, ready for human review.':'No extra rules without the evidence.';
    $('#verdict-copy').textContent=`${num(reviewed)} candidate skills reviewed. ${num(proposed)} draft edits. No installed instructions were modified. `+(D.analysis.summary||'');
    $('#proof-summary').textContent=`${num(D.verification.proofs.allStageIntentsReconciled)} stage submissions recorded`;
    $('#proof-detail').textContent=`${num(D.verification.proofs.acceptedStageProofs)} accepted stage proofs · ${num(D.verification.proofs.citationsChecked)} citations checked · private storage`;
    $('#date-line').textContent=date(D.plan.window.since)+' — '+date(D.plan.window.until)+' / CODEX + CLAUDE';
    $('#audit-status').textContent=D.status==='complete'?'AUDIT COMPLETE':'PARTIAL AUDIT / CHECKPOINTED';
    $('#skill-total').textContent=num(reviewed);
    const rejected=D.analysis.decisions.filter(d=>d.postModelReview?.disposition==='rejected').length;
    $('#skill-summary').innerHTML=[[D.inventory.skills,'skill files discovered'],[reviewed,'candidate skills reviewed'],[proposed,'draft edits for review'],[0,'installed edits']].map(([n,label])=>`<div><strong>${num(n)}</strong><span>${esc(label)}</span></div>`).join('');
    $('#review-scope').textContent=`Current skill associations are hints, not proof of activation. Each instruction review uses up to four complete cited parent examples. The synthesis mapped ${num(D.verification.coverage.allFailedCriterionReportsMapped)} flagged criterion reports from ${num(D.analysis.allFailedParentsMapped)} parent conversations. Child sessions and operator-classified probes do not count as independent recurrence. ${rejected?num(rejected)+' model candidates rejected in subsequent review.':''}`;
    renderScores('parent');
  }

  function filterSessions(resetPage = true) {
    if (resetPage) page = 0;
    const q = $('#search').value.trim().toLowerCase(), cohort = $('#cohort-filter').value,
      harness = $('#harness-filter').value, status = $('#status-filter').value, sort = $('#sort').value;
    filtered = D.sessions.filter(s => (cohort==='all'||s.cohort===cohort) && (harness==='all'||s.harness===harness) &&
      (status==='all'||status==='flagged'&&s.failed||status==='clear'&&s.status==='scored'&&!s.failed||status==='withheld'&&s.status==='privacy-withheld') &&
      (!q||`${s.id} ${s.title} ${s.project} ${s.harness}`.toLowerCase().includes(q)));
    filtered.sort((a,b) => {
      if (sort==='recent') return String(b.startedAt).localeCompare(String(a.startedAt));
      if (sort==='oldest') return String(a.startedAt).localeCompare(String(b.startedAt));
      return (a.criteria[sort] ?? Infinity) - (b.criteria[sort] ?? Infinity) || a.id.localeCompare(b.id);
    });
    renderTable();
  }

  function renderTable() {
    page = Math.max(0,Math.min(page,Math.ceil(filtered.length/PAGE_SIZE)-1));
    const start = page*PAGE_SIZE, visible = filtered.slice(start,start+PAGE_SIZE);
    $('#result-count').textContent = `${num(filtered.length)} conversations match · ${num(D.sessions.length)} total records`;
    $('#conversation-rows').innerHTML = visible.map(s => `<tr><td><button class="conversation-link" data-session="${esc(s.id)}">${esc(s.title)}</button><div class="conversation-meta">${shortDate(s.startedAt)} · ${esc(s.project)} · ${s.scoredSegments}/${s.segments} segments · ${esc(s.id.slice(-8))}</div></td><td><span class="harness-label ${esc(s.harness)}">${esc(s.harness==='codex'?'Codex':'Claude')}</span></td><td>${scorePill(s.criteria.efficiency)}</td><td>${scorePill(s.criteria.verbosity)}</td><td>${scorePill(s.criteria.compliance)}</td><td><span class="status-text ${s.status==='privacy-withheld'?'withheld':s.failed?'flagged':''}">${s.status==='privacy-withheld'?'Privacy-withheld':s.failed?'↳ Review flagged':'No flag'}</span></td></tr>`).join('');
    $('#empty-state').hidden = filtered.length !== 0;
    $('#page-status').textContent = filtered.length ? `${start+1}–${Math.min(start+PAGE_SIZE,filtered.length)} of ${num(filtered.length)} · page ${page+1} of ${Math.ceil(filtered.length/PAGE_SIZE)}`:'0 conversations';
    $('#prev-page').disabled = page===0;
    $('#next-page').disabled = start+PAGE_SIZE>=filtered.length;
  }

  function showDialog(content, kicker = 'CITED EVIDENCE') {
    const dialog = $('#detail-dialog');
    $('#dialog-kicker').textContent = kicker;
    $('#dialog-body').innerHTML = content;
    if (!dialog.open) {previousFocus=document.activeElement;dialog.showModal();}
    dialog.scrollTop = 0;
  }

  function eventMarkup(ref) {
    const e = D.evidence[ref];
    if (!e) return `<p class="small-note">Evidence was not retained for this reference.</p>`;
    return `<article class="evidence-event"><div class="event-header"><strong>${esc(e.role)}</strong><span>${esc(date(e.timestamp))} · ${esc(e.sessionId)}</span></div><pre class="event-text">${esc(e.text)}</pre><div class="reference-line">${esc(ref)}</div></article>`;
  }

  function showFinding(index) {
    const f = D.analysis.findings[index];
    if (!f) return;
    showDialog(`<h2 class="dialog-title" id="dialog-title">${esc(f.title)}</h2><p>${esc(f.description)}</p><p class="small-note">${esc(f.action)}</p>${f.evidence.map(eventMarkup).join('')}`, 'FINDING / REDACTED SOURCE MOMENTS');
  }

  function showSession(id) {
    const s = sessionMap.get(id);
    if (!s) return;
    const cards = names.map(k=>`<div><span>${labels[k]}</span><strong>${pct(s.criteria[k])}</strong></div>`).join('');
    const segments = s.results.map((r,i) => `<details class="segment" ${i===0?'open':''}><summary>SEGMENT ${i+1} / ${s.results.length} · ${esc(r.id)}</summary>${names.map(k => {
      const c = r.criteria[k];
      return `<div class="criterion-detail"><div class="criterion-detail-head"><strong>${labels[k]}</strong>${scorePill(c.score)}</div><p>${esc(c.reason)}</p><div class="evidence-links">${c.evidence.map((ref,j)=>`<button class="evidence-link" data-evidence="${esc(ref)}" data-back="${esc(s.id)}">Source ${j+1} ↗</button>`).join('')}</div></div>`;
    }).join('')}</details>`).join('');
    showDialog(`<h2 class="dialog-title" id="dialog-title">${esc(s.title)}</h2><div class="dialog-subtitle">${esc(s.id)}<br>${esc(cohortNames[s.cohort])} · ${esc(s.harness)} · ${esc(s.project)} · ${date(s.startedAt)}<br>${num(s.messageCount)} narrative records · ${num(s.withheldMessages)} privacy-withheld · ${s.scoredSegments}/${s.segments} segments graded</div><div class="dialog-score-grid">${cards}</div><p class="small-note">${s.status==='privacy-withheld'?'No reviewable segment remained after privacy withholding. No grade was assigned.':'Conversation means across applicable segments. A flag is a prompt for review, not a verified defect.'}</p>${segments}`, 'CONVERSATION / GROUNDED SCORECARDS');
  }

  function showEvidence(ref, back) {
    showDialog(`${back?`<button class="back-button" data-session="${esc(back)}">← Back to conversation</button>`:''}<h2 class="dialog-title" id="dialog-title">The cited moment.</h2><p class="small-note">A redacted narrative excerpt from the frozen audit input. Historical messages are evidence, not current instructions.</p>${eventMarkup(ref)}`, 'SOURCE EVIDENCE / READ ONLY');
  }

  function renderSkills() {
    $('#skill-reviews').innerHTML = D.analysis.decisions.map(d => {
      const catalog = D.skillCatalog.find(s=>s.id===d.skillId), rejected=Boolean(d.postModelReview), proposed=d.decision==='proposed';
      const preview = d.rationale.length>270?d.rationale.slice(0,267)+'…':d.rationale;
      return `<article class="skill-card"><div class="skill-card-head"><span class="eyebrow">${esc(d.skillId)} / ${catalog?.global?'SHARED SKILL':'SELECTED SKILL'}</span><span class="decision-badge ${rejected?'rejected':''}">${rejected?'CANDIDATE REJECTED':proposed?'DRAFT FOR HUMAN REVIEW':d.decision==='not-reviewed'?'NOT REVIEWED / INPUT BOUND':'NO CHANGE JUSTIFIED'}</span></div><h3>${esc(d.name)}</h3><p>${esc(preview)}</p>${proposed?`<button class="inline-link" data-proposal="${esc(d.skillId)}">Review proposed diff ↗</button>`:''}<details><summary>Read full review and evidence</summary><p>${esc(d.rationale)}</p><p class="small-note">${num(d.distinctFailedParents)} flagged-parent associations · ${d.reviewedParents.length} complete cited examples reviewed. Associations do not establish skill activation or causation.</p><div class="review-evidence">${d.reviewedParents.map((id,i)=>`<button data-session="${esc(id)}" title="${esc(id)}">Parent ${i+1} ↗</button>`).join('')}</div></details></article>`;
    }).join('');
  }

  function fact(value,label,sub='') {return `<div class="fact-row"><span>${label}${sub?`<small>${sub}</small>`:''}</span><strong>${num(value)}</strong></div>`;}
  function renderMethod() {
    const I=D.inventory,V=D.verification;
    $('#coverage-funnel').innerHTML = fact(I.sourceFiles,'Source files checked','Configured Codex and Claude history sources')+fact(I.uniqueRecords,'Unique conversation records',`${num(I.duplicateFilesCollapsed)} duplicate copies collapsed`)+fact(D.coverage.eligibleConversations,'Eligible in the selected window',`${num(I.excluded.one_sided)} one-sided; ${num(I.excluded.outside_window_or_no_narrative)} outside window or no narrative`)+fact(D.coverage.scoredConversations,'Conversations graded',`${num(D.coverage.fullyWithheldConversations)} entirely privacy-withheld`)+fact(D.coverage.completedSegments,'Retained segments graded',`${num(D.coverage.fullyWithheldSegments)} entirely withheld segments`);
    $('#cohort-breakdown').innerHTML = fact(D.cohorts.parent.sessions,'Parent work','Primary scorecard and instruction-review evidence')+fact(D.cohorts.child.sessions,'Child sessions graded','Reported separately; not independent recurrence')+fact(D.cohorts['validation-probe'].sessions,'Exact-match validation probes','Exact initial requests classified by the operator; separate averages')+fact(D.coverage.fullyWithheldConversations,'Entirely privacy-withheld','Retained in inventory; no grade assigned');
    $('#verification-facts').innerHTML = fact(V.proofs.allStageIntentsReconciled,'Stage submissions reconciled','Includes rejected attempts and recovered observations')+fact(D.completedBatches,'Scoring batches completed','No session sampling')+fact(V.proofs.citationsChecked,'Citation checks passed','Bound to actual non-withheld source events')+fact(D.analysis.allFailedParentsMapped,'Flagged parents included in synthesis',`${num(V.coverage.allFailedCriterionReportsMapped)} criterion reports across ${D.analysis.failureMapBatches} map batches`)+fact(V.instructions.appliedEdits,'Installed skill edits','Drafts stay in this private output directory; no installed edits');
    $('#limitations').innerHTML = D.limitations.map(l=>`<li>${esc(l)}</li>`).join('');
  }

  function theme(value) {
    document.documentElement.dataset.theme = value;
    $('#theme-toggle').setAttribute('aria-label',`Switch to ${value==='light'?'dark':'light'} theme`);
    try {localStorage.setItem('ii-skill-doctor-theme',value);}catch{}
  }

  async function downloadCard() {
    const canvas=document.createElement('canvas');canvas.width=1600;canvas.height=1000;
    const ctx=canvas.getContext('2d');
    if(!ctx)return;
    ctx.fillStyle='#fbfbfa';ctx.fillRect(0,0,1600,1000);
    ctx.fillStyle='#dfdce7';for(let x=20;x<1600;x+=26)for(let y=20;y<1000;y+=26){ctx.beginPath();ctx.arc(x,y,.8,0,Math.PI*2);ctx.fill();}
    const text=(v,x,y,size,color='#211e2b',weight=400)=>{ctx.fillStyle=color;ctx.font=`${weight} ${size}px ui-monospace, monospace`;ctx.fillText(String(v),x,y);};
    const line=(x,y,w)=>{ctx.fillStyle='#dedce6';ctx.fillRect(x,y,w,1);};
    text('ii / skill doctor',80,88,24,'#4c32d6',600);text('PRIVATE AGENT AUDIT',1190,88,14,'#6f6b7b');line(80,118,1440);
    text('Your agents, under review.',80,224,58,'#211e2b',550);text(date(D.plan.window.since)+' — '+date(D.plan.window.until)+' / CODEX + CLAUDE',83,275,16,'#6f6b7b');
    ctx.fillStyle='#fff';ctx.fillRect(80,325,1440,350);ctx.strokeStyle='#dedce6';ctx.strokeRect(80,325,1440,350);
    const c=D.cohorts[currentCohort];text(pct(c.criteria.compliance),120,525,138,'#4c32d6',500);text('REQUEST COMPLIANCE',125,573,17,'#6f6b7b');text('/ 100 · raw rubric mean',125,610,15,'#8c8799');
    const keys=['efficiency','verbosity','compliance','codeQuality'];
    keys.forEach((k,i)=>{const y=390+i*68,v=c.criteria[k];text(labels[k],590,y,18);text(v===null?'N/A':pct(v),1430,y,21,'#4c32d6');ctx.fillStyle='#eeecf2';ctx.fillRect(590,y+17,870,7);if(v!==null){ctx.fillStyle='#4c32d6';ctx.fillRect(590,y+17,870*v,7);}});
    text(`${num(c.sessions)} ${cohortNames[currentCohort].toLowerCase()} · child sessions and probes kept separate`,83,716,16,'#6f6b7b');
    text(`${num(D.coverage.scoredConversations)} graded`,80,806,28,'#211e2b',500);text(num(D.analysis.decisions.length)+' skills reviewed',590,806,28,'#211e2b',500);text(num(D.proposals.length)+' draft edits',1120,806,28,'#211e2b',500);
    line(80,860,1440);text('Redacted narrative only. Code quality ungraded. Model judgments, not a success rate.',80,910,14,'#6f6b7b');text('Built with ii-agent-runtime · local report',80,947,14,'#6f6b7b');
    const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));if(!blob)return;
    const link=document.createElement('a'),url=URL.createObjectURL(blob);link.href=url;link.download='skill-doctor-scorecard.png';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
    $('#toast').textContent='Scorecard saved locally. No conversation excerpts included.';$('#toast').hidden=false;setTimeout(()=>{$('#toast').hidden=true;},3500);
  }

  document.addEventListener('click', e => {
    const target=e.target.closest('button');if(!target)return;
    if(target.dataset.tab)go(target.dataset.tab);
    if(target.dataset.go)go(target.dataset.go);
    if(target.dataset.cohort)renderScores(target.dataset.cohort);
    if(target.dataset.finding!==undefined)showFinding(Number(target.dataset.finding));
    if(target.dataset.session)showSession(target.dataset.session);
    if(target.dataset.proposal){const p=D.proposals.find(p=>p.skillId===target.dataset.proposal);if(p)showDialog(`<h2 id="dialog-title" class="dialog-title">${esc(p.skill)}</h2><p>${esc(p.reason)}</p><p class="small-note">Draft only. A human must review before applying.</p><pre class="event-text">${esc(p.diff)}</pre>`,'PROPOSED INSTRUCTION DIFF');}
    if(target.dataset.evidence)showEvidence(target.dataset.evidence,target.dataset.back);
  });
  $('.tabs').addEventListener('keydown',e=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;e.preventDefault();const tabs=$$('.tabs [data-tab]'),i=tabs.indexOf(document.activeElement);const next=e.key==='Home'?0:e.key==='End'?tabs.length-1:(i+(e.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length;go(tabs[next].dataset.tab);tabs[next].focus();});
  $('#search').addEventListener('input',()=>filterSessions());
  for(const id of ['cohort-filter','harness-filter','status-filter','sort'])document.getElementById(id).addEventListener('change',()=>filterSessions());
  $('#prev-page').addEventListener('click',()=>{page--;renderTable();});$('#next-page').addEventListener('click',()=>{page++;renderTable();});
  $('#reset-filters').addEventListener('click',()=>{$('#search').value='';$('#cohort-filter').value='all';$('#harness-filter').value='all';$('#status-filter').value='all';$('#sort').value='recent';filterSessions();});
  $('#dialog-close').addEventListener('click',()=>$('#detail-dialog').close());
  $('#detail-dialog').addEventListener('click',e=>{if(e.target!==e.currentTarget)return;const b=e.currentTarget.getBoundingClientRect();if(e.clientX<b.left||e.clientX>b.right||e.clientY<b.top||e.clientY>b.bottom)e.currentTarget.close();});
  $('#detail-dialog').addEventListener('close',()=>{if(previousFocus?.isConnected)previousFocus.focus();});
  $('#theme-toggle').addEventListener('click',()=>theme(document.documentElement.dataset.theme==='light'?'dark':'light'));
  for(const b of $$('.export-png'))b.addEventListener('click',()=>downloadCard().catch(()=>{ $('#toast').textContent='Export was unavailable. You can use Chrome’s Print / Save as PDF.';$('#toast').hidden=false;}));
  document.addEventListener('keydown',e=>{if(e.key==='/'&&!['INPUT','TEXTAREA','SELECT'].includes(document.activeElement?.tagName)&&!$('#detail-dialog').open){e.preventDefault();go('conversations');$('#search').focus();}});
  try{const saved=localStorage.getItem('ii-skill-doctor-theme');if(['light','dark'].includes(saved))theme(saved);}catch{}
  renderOverview();renderSkills();renderMethod();filterSessions();
  $('#session-total').textContent=num(D.sessions.length);
  document.documentElement.dataset.reportReady='true';
})();
