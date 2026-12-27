(() => {
'use strict';

const $ = (s, root=document) => root.querySelector(s);
const $$ = (s, root=document) => [...root.querySelectorAll(s)];
const uid = (p='id') => `${p}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2,8)}`;
const pad = n => String(n).padStart(2,'0');
const today = () => { const d=new Date(); return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`; };
const addDays = (date, days) => { const d=new Date(`${date}T12:00:00`); d.setDate(d.getDate()+days); return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`; };
const daysBetween = (from, to=today()) => Math.floor((new Date(`${to}T12:00:00`)-new Date(`${from}T12:00:00`))/86400000);
const money = n => `${Math.round(Number(n)||0).toLocaleString('ko-KR')}원`;
const num = v => Number(String(v ?? '').replace(/[원,\s]/g,'')) || 0;
const esc = v => String(v ?? '').replace(/[&<>'"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));
const dateLabel = d => d ? d.replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$1.$2.$3') : '-';
const norm = s => String(s||'').replace(/[\s\-().]/g,'').toLowerCase();

let state = freshData();
let currentView = 'dashboard';
let importContext = null;

function migrateState(s){
  if(!s || typeof s!=='object') return freshData();
  for(const key of ['periods','customers','products','sales','payments','returns','paymentPlans','notes','periodCustomers','imports','deletionHistory']) if(!Array.isArray(s[key])) s[key]=[];
  const findPeriod=(date)=>s.periods.filter(p=>p.startDate<=date&&(!p.endDate||date<=p.endDate)).sort((a,b)=>b.startDate.localeCompare(a.startDate))[0]||s.periods.find(p=>p.id===s.selectedPeriodId)||s.periods[0];
  s.customers.forEach(c=>{
    c.address=c.address||''; c.memo=c.memo||''; c.registrationDate=c.registrationDate||c.createdAt||today();
    c.registrationPeriodId=c.registrationPeriodId||findPeriod(c.registrationDate)?.id||''; c.status=c.status||'active';
  });
  s.products.forEach(p=>{
    if(p.price==null){ const sample=s.sales.find(x=>x.productId===p.id); p.price=sample?.unitPrice||sample?.amount||0; }
    p.memo=p.memo||''; if(p.active==null)p.active=true;
  });
  s.notes.forEach(n=>{
    n.dueDate=n.dueDate||''; n.originalDueDate=n.originalDueDate||n.dueDate||''; n.completionDate=n.completionDate||'';
    if(n.done==null)n.done=n.status==='completed'; n.status=n.done?'completed':(n.dueDate?'scheduled':'open');
    if(!['수금','판매','반품','기타'].includes(n.type))n.type='기타';
  });
  s.version=2;
  return s;
}
function saveState(){ flushCloud(); }
function activePeriodId(){ return state.selectedPeriodId || state.periods.find(p=>p.status==='active')?.id || state.periods[0]?.id; }
function periodForDate(date){
  if(!date)return state.periods.find(p=>p.id===activePeriodId())||state.periods[0]||null;
  return state.periods.filter(p=>p.startDate<=date&&(!p.endDate||date<=p.endDate)).sort((a,b)=>b.startDate.localeCompare(a.startDate))[0] || state.periods.find(p=>p.id===activePeriodId()) || state.periods[0] || null;
}
function periodName(id){ return state.periods.find(p=>p.id===id)?.name || '-'; }
function customer(id){ return state.customers.find(c=>c.id===id); }
function product(id){ return state.products.find(p=>p.id===id); }
function toast(msg){ if(cloudBusy)return; const el=document.createElement('div'); el.className='toast'; el.textContent=msg; $('#toastRoot').appendChild(el); setTimeout(()=>el.remove(),2800); }

function completedReturnsForSale(saleId, source=state){ return source.returns.filter(r=>r.saleId===saleId && r.status==='completed').reduce((a,r)=>a+num(r.amount),0); }
function scheduledReturnsForSale(saleId){ return state.returns.filter(r=>r.saleId===saleId && r.status==='scheduled').reduce((a,r)=>a+num(r.amount),0); }
function allocatedToSale(saleId, source=state){ return source.payments.reduce((sum,p)=>sum+(p.allocations||[]).filter(a=>a.saleId===saleId).reduce((x,a)=>x+num(a.amount),0),0); }
function saleOutstanding(sale, source=state){ return Math.max(0, num(sale.amount)-completedReturnsForSale(sale.id,source)-allocatedToSale(sale.id,source)); }
function periodSales(periodId=activePeriodId()){ return state.sales.filter(s=>s.periodId===periodId); }
function customerSales(customerId, periodId=null){ return state.sales.filter(s=>s.customerId===customerId && (!periodId || s.periodId===periodId)); }
function customerBalance(customerId, periodId=null){
  const sales=state.sales.filter(s=>s.customerId===customerId && (!periodId||s.periodId===periodId)).reduce((a,s)=>a+num(s.amount),0);
  const returns=state.returns.filter(r=>r.customerId===customerId&&r.status==='completed'&&(!periodId||r.periodId===periodId)).reduce((a,r)=>a+num(r.amount),0);
  const pays=state.payments.filter(p=>p.customerId===customerId&&(!periodId||p.periodId===periodId)).reduce((a,p)=>a+num(p.amount),0);
  return sales-returns-pays;
}
function oldestUnpaid(customerId, periodId=null){
  return customerSales(customerId,periodId).filter(s=>saleOutstanding(s)>0).sort((a,b)=>a.date.localeCompare(b.date))[0] || null;
}
function currentPeriodCustomers(){
  const pid=activePeriodId();
  const ids=new Set(state.periodCustomers.filter(x=>x.periodId===pid&&x.active).map(x=>x.customerId));
  return state.customers.filter(c=>ids.has(c.id)&&c.status!=='deleted');
}
function allocateFIFO(customerId, amount, periodId, source=state){
  let left=num(amount); const out=[];
  const sales=source.sales.filter(s=>s.customerId===customerId&&s.periodId===periodId).sort((a,b)=>a.date.localeCompare(b.date));
  for(const s of sales){
    const rem=saleOutstanding(s,source); if(rem<=0||left<=0) continue;
    const use=Math.min(rem,left); out.push({saleId:s.id,amount:use}); left-=use;
  }
  return out;
}
function customerSummary(c, periodId=activePeriodId()){
  const balance=customerBalance(c.id,periodId);
  const oldest=oldestUnpaid(c.id,periodId);
  const sales=customerSales(c.id,periodId).slice().sort((a,b)=>a.date.localeCompare(b.date));
  const recentSale=sales.slice().sort((a,b)=>b.date.localeCompare(a.date))[0]||null;
  const lastPayment=state.payments.filter(p=>p.customerId===c.id&&p.periodId===periodId).sort((a,b)=>b.date.localeCompare(a.date))[0]||null;
  const windowSales=oldest?sales.filter(s=>s.date>=oldest.date&&s.date<=today()):[];
  return {customer:c,balance,oldest,days:oldest?Math.max(0,daysBetween(oldest.date)):null,recentSale,lastPayment,windowSales,windowCount:windowSales.length,windowAmount:windowSales.reduce((a,x)=>a+num(x.amount),0)};
}
function statusBadge(item){
  if(item.status==='completed') return '<span class="badge completed">완료</span>';
  if(item.status==='cancelled') return '<span class="badge cancelled">취소</span>';
  const diff=daysBetween(item.dueDate);
  if(diff>0) return '<span class="badge late">기한경과</span>';
  if(diff===0) return '<span class="badge today">오늘 예정</span>';
  return '<span class="badge scheduled">예정</span>';
}

function renderAll(){
  renderPeriodSelect(); renderTopAlerts();
  renderDashboard(); renderCustomers(); renderPeriods(); renderNotes(); renderStats(); renderImports(); renderSettings();
  showView(currentView,false);
}
function renderPeriodSelect(){
  const sel=$('#globalPeriod');
  sel.innerHTML=state.periods.map(p=>`<option value="${p.id}" ${p.id===activePeriodId()?'selected':''}>${esc(p.name)}${p.status==='active'?' · 진행중':''}</option>`).join('');
}
function dueItems(){
  const pid=activePeriodId(); const t=today();
  const plans=state.paymentPlans.filter(x=>x.periodId===pid&&x.status==='scheduled'&&x.dueDate<=t).map(x=>({...x,kind:'paymentPlan'}));
  const returns=state.returns.filter(x=>x.periodId===pid&&x.status==='scheduled'&&x.dueDate<=t).map(x=>({...x,kind:'returnPlan'}));
  const notes=state.notes.filter(x=>x.periodId===pid&&!x.done&&x.dueDate&&x.dueDate<=t).map(x=>({...x,registerDate:x.date,amount:0,memo:x.content,kind:'notePlan'}));
  return [...plans,...returns,...notes].sort((a,b)=>a.dueDate.localeCompare(b.dueDate));
}
function renderTopAlerts(){
  const items=dueItems(); const todayCount=items.filter(x=>x.dueDate===today()).length; const late=items.filter(x=>x.dueDate<today()).length;
  $('#topAlerts').innerHTML=`<div class="alert-strip">
    <button class="alert-chip ${todayCount?'due':''}" data-action="showDue">오늘 예정 ${todayCount}건</button>
    <button class="alert-chip ${late?'late':''}" data-action="showDue">지연 알림 ${late}건</button>
    <span class="alert-chip">예정 건은 실제 완료 전 금액에 반영되지 않습니다.</span>
  </div>`;
}
function renderDashboard(){
  const pid=activePeriodId();
  const sales=state.sales.filter(x=>x.periodId===pid).reduce((a,x)=>a+num(x.amount),0);
  const returns=state.returns.filter(x=>x.periodId===pid&&x.status==='completed').reduce((a,x)=>a+num(x.amount),0);
  const payments=state.payments.filter(x=>x.periodId===pid).reduce((a,x)=>a+num(x.amount),0);
  const balance=currentPeriodCustomers().reduce((a,c)=>a+customerBalance(c.id,pid),0);
  const customers=currentPeriodCustomers().map(c=>customerSummary(c,pid)).filter(x=>x.balance!==0).sort((a,b)=>{
    if(!a.oldest&&b.oldest)return 1;if(a.oldest&&!b.oldest)return -1;if(!a.oldest&&!b.oldest)return b.balance-a.balance;return a.oldest.date.localeCompare(b.oldest.date);
  });
  $('#dashboardView').innerHTML=`
    <div class="grid cards">
      ${metric('판매총액',sales)}${metric('반품완료',returns)}${metric('수금총액',payments)}${metric('현재 잔액',balance,true)}
    </div>
    <div class="section-head"><h2>오래된 미수 순</h2><button data-view-link="customers">고객 전체 보기</button></div>
    <div class="table-wrap"><table class="table dashboard-table"><thead><tr><th>고객</th><th class="align-right">잔액</th><th>미수 시작 판매건</th><th>최근 판매건</th><th>미수기간 판매</th><th>최근 수금</th><th>경과일</th></tr></thead><tbody>
      ${customers.length?customers.slice(0,15).map(x=>`<tr class="clickable" data-action="customerDetail" data-id="${x.customer.id}"><td><strong>${esc(x.customer.name)}</strong><div class="muted">${esc(x.customer.code||'코드 없음')}</div></td><td class="align-right ${x.balance<0?'negative':''}">${money(x.balance)}</td><td>${x.oldest?`<strong>${dateLabel(x.oldest.date)}</strong><div>${esc(x.oldest.productName)}</div><div class="muted">미수 ${money(saleOutstanding(x.oldest))}</div>`:'-'}</td><td>${x.recentSale?`<strong>${dateLabel(x.recentSale.date)}</strong><div>${esc(x.recentSale.productName)}</div><div class="muted">${money(x.recentSale.amount)}</div>`:'-'}</td><td>${x.oldest?`<button class="detail-link" data-action="unpaidWindowDetails" data-id="${x.customer.id}">${x.windowCount}건 · ${money(x.windowAmount)}</button>`:'-'}</td><td>${x.lastPayment?`<strong>${dateLabel(x.lastPayment.date)}</strong><div class="muted">${money(x.lastPayment.amount)}</div>`:'-'}</td><td>${x.oldest?`${x.days}일`:'-'}</td></tr>`).join(''):'<tr><td colspan="7" class="empty">잔액이 있는 고객이 없습니다.</td></tr>'}
    </tbody></table></div>`;
}
function metric(label,value,negativeRed=false){ return `<div class="card metric"><div class="label">${label}</div><div class="value ${negativeRed&&value<0?'negative':''}">${money(value)}</div></div>`; }
function renderDueItem(x){
  const c=customer(x.customerId); const isPay=x.kind==='paymentPlan', isReturn=x.kind==='returnPlan', isNote=x.kind==='notePlan';
  const title=isPay?'수금예정':isReturn?'반품예정':`${x.type||'기타'} 메모예정`;
  return `<div class="list-item"><div class="main"><div class="title">${title} · ${esc(c?.name||'-')}${isNote?'':` · ${money(x.amount)}`}</div><div class="sub">등록 ${dateLabel(x.registerDate||x.date)} · 예정 ${dateLabel(x.dueDate)}${x.memo?` · ${esc(x.memo)}`:''}</div></div><div class="actions">${statusBadge(x)}<button class="small primary" data-action="completeDue" data-kind="${x.kind}" data-id="${x.id}">완료</button><button class="small" data-action="editDue" data-kind="${x.kind}" data-id="${x.id}">수정</button></div></div>`;
}
function renderCustomers(){
  const pid=activePeriodId();
  const q=norm($('#customerSearch')?.value||''); const dayVal=$('#daysFilter')?.value||''; const mode=$('#daysMode')?.value||'gte'; const sort=$('#customerSort')?.value||'oldest';
  let list=currentPeriodCustomers().map(c=>customerSummary(c,pid));
  if(q) list=list.filter(x=>norm(`${x.customer.name}${x.customer.code}${x.customer.phone}${x.customer.address}`).includes(q));
  if(dayVal!==''){ const d=num(dayVal); list=list.filter(x=>x.oldest && (mode==='eq'?x.days===d:x.days>=d)); }
  list.sort((a,b)=>{ if(sort==='balance') return b.balance-a.balance; if(sort==='name') return a.customer.name.localeCompare(b.customer.name,'ko'); if(!a.oldest&&b.oldest)return 1;if(a.oldest&&!b.oldest)return -1;if(!a.oldest&&!b.oldest)return b.balance-a.balance;return a.oldest.date.localeCompare(b.oldest.date); });
  const products=state.products.filter(p=>p.active!==false).sort((a,b)=>a.name.localeCompare(b.name,'ko'));
  $('#customersView').innerHTML=`
    <div class="section-head"><div><h2>고객</h2><div class="muted">${esc(periodName(pid))} 유지 고객 ${currentPeriodCustomers().length}명</div></div><div class="actions"><button data-action="addCustomer">＋ 고객</button><button data-action="addProduct">＋ 상품</button></div></div>
    <div class="card toolbar">
      <div class="field"><label>고객 검색</label><input id="customerSearch" value="${esc($('#customerSearch')?.value||'')}" placeholder="이름·코드·전화번호·주소"></div>
      <div class="field"><label>미수 경과일</label><input id="daysFilter" type="number" min="0" value="${esc(dayVal)}" placeholder="예: 30"></div>
      <div class="field"><label>검색 방식</label><select id="daysMode"><option value="gte" ${mode==='gte'?'selected':''}>입력일 이상</option><option value="eq" ${mode==='eq'?'selected':''}>정확히 입력일</option></select></div>
      <div class="field"><label>정렬</label><select id="customerSort"><option value="oldest" ${sort==='oldest'?'selected':''}>오래된 미수 순</option><option value="balance" ${sort==='balance'?'selected':''}>잔액 큰 순</option><option value="name" ${sort==='name'?'selected':''}>이름 순</option></select></div>
      <button data-action="applyCustomerFilter" class="primary">조회</button>
    </div>
    <div class="table-wrap" style="margin-top:12px"><table class="table"><thead><tr><th>고객명</th><th>코드/전화</th><th class="align-right">잔액</th><th>미수 시작 판매건</th><th>최근 판매건</th><th>미수기간 판매</th><th>최근 수금</th><th>경과일</th></tr></thead><tbody>
      ${list.length?list.map(x=>`<tr class="clickable" data-action="customerDetail" data-id="${x.customer.id}"><td><button class="customer-link" data-action="customerDetail" data-id="${x.customer.id}">${esc(x.customer.name)}</button></td><td>${esc(x.customer.code||'-')}<div class="muted">${esc(x.customer.phone||'-')}</div></td><td class="align-right ${x.balance<0?'negative':''}"><strong>${money(x.balance)}</strong></td><td>${x.oldest?`<strong>${dateLabel(x.oldest.date)}</strong><div>${esc(x.oldest.productName)}</div><div class="muted">${money(saleOutstanding(x.oldest))}</div>`:'-'}</td><td>${x.recentSale?`<strong>${dateLabel(x.recentSale.date)}</strong><div>${esc(x.recentSale.productName)}</div><div class="muted">${money(x.recentSale.amount)}</div>`:'-'}</td><td>${x.oldest?`<button class="detail-link" data-action="unpaidWindowDetails" data-id="${x.customer.id}">${x.windowCount}건 · ${money(x.windowAmount)}</button>`:'-'}</td><td>${x.lastPayment?`<strong>${dateLabel(x.lastPayment.date)}</strong><div class="muted">${money(x.lastPayment.amount)}</div>`:'-'}</td><td>${x.oldest?`${x.days}일`:'-'}</td></tr>`).join(''):'<tr><td colspan="8" class="empty">검색 결과가 없습니다.</td></tr>'}
    </tbody></table></div>
    <div class="section-head"><h3>등록 상품</h3><button data-action="addProduct">＋ 상품 등록</button></div>
    <div class="table-wrap"><table class="table"><thead><tr><th>상품명</th><th>상품코드</th><th class="align-right">기본가격</th><th>상품메모</th></tr></thead><tbody>${products.length?products.map(p=>`<tr><td><strong>${esc(p.name)}</strong></td><td>${esc(p.code||'-')}</td><td class="align-right">${money(p.price||0)}</td><td>${esc(p.memo||'-')}</td></tr>`).join(''):'<tr><td colspan="4" class="empty">등록 상품이 없습니다.</td></tr>'}</tbody></table></div>`;
}
function renderPeriods(){
  $('#periodsView').innerHTML=`
    <div class="section-head"><div><h2>영업기간 관리</h2><div class="muted">새 기간을 만들 때 기존 고객을 선택해 그대로 유지할 수 있습니다.</div></div><button class="primary" data-action="addPeriod">＋ 새 영업기간</button></div>
    <div class="grid">${state.periods.slice().sort((a,b)=>b.startDate.localeCompare(a.startDate)).map(p=>{
      const count=state.periodCustomers.filter(x=>x.periodId===p.id&&x.active).length;
      const sales=state.sales.filter(x=>x.periodId===p.id).reduce((a,x)=>a+num(x.amount),0);
      const bal=state.periodCustomers.filter(x=>x.periodId===p.id&&x.active).reduce((a,x)=>a+customerBalance(x.customerId,p.id),0);
      return `<div class="card"><div class="section-head" style="margin:0"><div><h3>${esc(p.name)}</h3><div class="muted">${dateLabel(p.startDate)} ~ ${p.endDate?dateLabel(p.endDate):'진행중'} · 고객 ${count}명</div></div><span class="badge ${p.status==='active'?'completed':'cancelled'}">${p.status==='active'?'진행중':'종료'}</span></div><div class="summary-line" style="margin-top:14px"><span>판매 <strong>${money(sales)}</strong></span><span>잔액 <strong class="${bal<0?'negative':''}">${money(bal)}</strong></span></div><div class="actions" style="margin-top:14px"><button data-action="selectPeriod" data-id="${p.id}">이 기간 보기</button><button data-action="editPeriod" data-id="${p.id}">수정</button>${p.status==='active'?`<button data-action="closePeriod" data-id="${p.id}">기간 종료</button>`:''}</div></div>`;
    }).join('')}</div>`;
}

function renderNotes(){
  const pid=activePeriodId(); const type=$('#noteTypeFilter')?.value||''; const customerId=$('#noteCustomerFilter')?.value||''; const q=norm($('#noteSearch')?.value||''); const from=$('#noteFrom')?.value||''; const to=$('#noteTo')?.value||'';
  let notes=state.notes.filter(n=>n.periodId===pid);
  if(type)notes=notes.filter(n=>n.type===type); if(customerId)notes=notes.filter(n=>n.customerId===customerId); if(q)notes=notes.filter(n=>norm(`${n.content}${customer(n.customerId)?.name}`).includes(q)); if(from)notes=notes.filter(n=>n.date>=from); if(to)notes=notes.filter(n=>n.date<=to);
  notes.sort((a,b)=>b.date.localeCompare(a.date));
  $('#notesView').innerHTML=`<div class="section-head"><div><h2>고객 메모</h2><div class="muted">고객별·유형별·날짜별로 모아보고 예정일은 상단 알림에 표시합니다.</div></div><button class="primary" data-action="addNote">＋ 메모</button></div>
  <div class="card toolbar"><div class="field"><label>고객</label><select id="noteCustomerFilter"><option value="">전체 고객</option>${currentPeriodCustomers().map(c=>`<option value="${c.id}" ${customerId===c.id?'selected':''}>${esc(c.name)} (${esc(c.code||'-')})</option>`).join('')}</select></div><div class="field"><label>유형</label><select id="noteTypeFilter"><option value="">전체</option>${['수금','판매','반품','기타'].map(x=>`<option ${type===x?'selected':''}>${x}</option>`).join('')}</select></div><div class="field"><label>시작일</label><input id="noteFrom" type="date" value="${from}"></div><div class="field"><label>종료일</label><input id="noteTo" type="date" value="${to}"></div><div class="field"><label>검색</label><input id="noteSearch" value="${esc($('#noteSearch')?.value||'')}" placeholder="고객·내용"></div><button class="primary" data-action="applyNoteFilter">조회</button></div>
  <div class="card" style="margin-top:12px">${notes.length?`<div class="list">${notes.map(n=>`<div class="list-item"><div class="main"><div class="title"><button class="customer-link" data-action="customerDetail" data-id="${n.customerId}">${esc(customer(n.customerId)?.name||'-')}</button> · <span class="badge note">${esc(n.type)}</span> ${n.done?'<span class="badge completed">완료</span>':n.dueDate?statusBadge(n):''}</div><div class="sub">입력 ${dateLabel(n.date)}${n.dueDate?` · 예정 ${dateLabel(n.dueDate)}`:''} · ${esc(n.content)}</div></div><div class="actions"><button class="small" data-action="editNote" data-id="${n.id}">수정</button><button class="small" data-action="toggleNote" data-id="${n.id}">${n.done?'미완료로':'완료'}</button><button class="small" data-action="deleteNote" data-id="${n.id}">삭제</button></div></div>`).join('')}</div>`:'<div class="empty">메모가 없습니다.</div>'}</div>`;
}
function renderStats(){
  const pid=activePeriodId(); const period=state.periods.find(p=>p.id===pid); const from=$('#statsFrom')?.value||period?.startDate||''; const to=$('#statsTo')?.value||today(); const group=$('#statsGroup')?.value||'product';
  const sales=state.sales.filter(s=>s.periodId===pid&&(!from||s.date>=from)&&(!to||s.date<=to));
  const rets=state.returns.filter(r=>r.periodId===pid&&r.status==='completed'&&(!from||r.completionDate>=from)&&(!to||r.completionDate<=to));
  const pays=state.payments.filter(p=>p.periodId===pid&&(!from||p.date>=from)&&(!to||p.date<=to));
  const notes=state.notes.filter(n=>n.periodId===pid&&(!from||n.date>=from)&&(!to||n.date<=to));
  const totalSales=sales.reduce((a,x)=>a+num(x.amount),0), totalRet=rets.reduce((a,x)=>a+num(x.amount),0), totalPay=pays.reduce((a,x)=>a+num(x.amount),0);
  let detail='';
  if(group==='product'){
    const rows=new Map();
    const get=(key,name)=>{if(!rows.has(key))rows.set(key,{name,sales:0,returns:0,paid:0,outstanding:0});return rows.get(key);};
    sales.forEach(s=>get(s.productId||s.productName,s.productName).sales+=num(s.amount));
    rets.forEach(r=>{const s=state.sales.find(x=>x.id===r.saleId);get(s?.productId||r.productName,r.productName).returns+=num(r.amount);});
    pays.forEach(p=>(p.allocations||[]).forEach(a=>{const s=state.sales.find(x=>x.id===a.saleId);if(s&&s.periodId===pid)get(s.productId||s.productName,s.productName).paid+=num(a.amount);}));
    state.sales.filter(s=>s.periodId===pid).forEach(s=>get(s.productId||s.productName,s.productName).outstanding+=saleOutstanding(s));
    detail=`<div class="section-head"><h3>판매물품별 현황</h3></div><div class="table-wrap"><table class="table"><thead><tr><th>상품</th><th class="align-right">판매총액</th><th class="align-right">반품총액</th><th class="align-right">배정 수금액</th><th class="align-right">현재 미수금</th></tr></thead><tbody>${[...rows.values()].length?[...rows.values()].sort((a,b)=>b.sales-a.sales).map(x=>`<tr><td>${esc(x.name)}</td><td class="align-right">${money(x.sales)}</td><td class="align-right">${money(x.returns)}</td><td class="align-right">${money(x.paid)}</td><td class="align-right">${money(x.outstanding)}</td></tr>`).join(''):'<tr><td colspan="5" class="empty">자료가 없습니다.</td></tr>'}</tbody></table></div>`;
  }else if(group==='customer'){
    const rows=currentPeriodCustomers().map(c=>{const cs=sales.filter(x=>x.customerId===c.id).reduce((a,x)=>a+num(x.amount),0);const cr=rets.filter(x=>x.customerId===c.id).reduce((a,x)=>a+num(x.amount),0);const cp=pays.filter(x=>x.customerId===c.id).reduce((a,x)=>a+num(x.amount),0);return {c,cs,cr,cp,bal:customerBalance(c.id,pid),old:oldestUnpaid(c.id,pid)};}).filter(x=>x.cs||x.cr||x.cp||x.bal);
    detail=`<div class="section-head"><h3>고객별 현황</h3></div><div class="table-wrap"><table class="table"><thead><tr><th>고객</th><th class="align-right">판매</th><th class="align-right">반품</th><th class="align-right">수금</th><th class="align-right">현재 잔액</th><th>미수 시작일</th></tr></thead><tbody>${rows.length?rows.sort((a,b)=>b.bal-a.bal).map(x=>`<tr><td><button class="customer-link" data-action="customerDetail" data-id="${x.c.id}">${esc(x.c.name)}</button></td><td class="align-right">${money(x.cs)}</td><td class="align-right">${money(x.cr)}</td><td class="align-right">${money(x.cp)}</td><td class="align-right ${x.bal<0?'negative':''}">${money(x.bal)}</td><td>${x.old?dateLabel(x.old.date):'-'}</td></tr>`).join(''):'<tr><td colspan="6" class="empty">자료가 없습니다.</td></tr>'}</tbody></table></div>`;
  }else if(group==='memo'){
    detail=`<div class="section-head"><h3>메모별 현황</h3></div><div class="table-wrap"><table class="table"><thead><tr><th>입력일</th><th>고객</th><th>유형</th><th>예정일</th><th>상태</th><th>내용</th></tr></thead><tbody>${notes.length?notes.sort((a,b)=>b.date.localeCompare(a.date)).map(n=>`<tr><td>${dateLabel(n.date)}</td><td><button class="customer-link" data-action="customerDetail" data-id="${n.customerId}">${esc(customer(n.customerId)?.name||'-')}</button></td><td>${esc(n.type)}</td><td>${n.dueDate?dateLabel(n.dueDate):'-'}</td><td>${n.done?'<span class="badge completed">완료</span>':n.dueDate?statusBadge(n):'<span class="badge cancelled">일반메모</span>'}</td><td>${esc(n.content)}</td></tr>`).join(''):'<tr><td colspan="6" class="empty">메모가 없습니다.</td></tr>'}</tbody></table></div>`;
  }else{
    const types=[['판매',totalSales],['반품',totalRet],['수금',totalPay],['메모',notes.length]];
    detail=`<div class="section-head"><h3>거래유형별 요약</h3></div><div class="grid cards">${types.map(([n,v])=>n==='메모'?`<div class="card metric"><div class="label">${n}</div><div class="value">${v}건</div></div>`:metric(n,v)).join('')}</div>`;
  }
  $('#statsView').innerHTML=`<div class="section-head"><div><h2>통계</h2><div class="muted">조회 기준을 직접 선택해 판매물품별·고객별·메모별로 확인합니다.</div></div></div>
  <div class="card toolbar"><div class="field"><label>조회 기준</label><select id="statsGroup"><option value="product" ${group==='product'?'selected':''}>판매물품별</option><option value="customer" ${group==='customer'?'selected':''}>고객별</option><option value="memo" ${group==='memo'?'selected':''}>메모별</option><option value="type" ${group==='type'?'selected':''}>거래유형별</option></select></div><div class="field"><label>시작일</label><input id="statsFrom" type="date" value="${from}"></div><div class="field"><label>종료일</label><input id="statsTo" type="date" value="${to}"></div><button class="primary" data-action="applyStats">조회</button></div>
  <div class="grid cards" style="margin-top:12px">${metric('조회 판매총액',totalSales)}${metric('조회 반품총액',totalRet)}${metric('조회 수금총액',totalPay)}${metric('현재 전체 미수',currentPeriodCustomers().reduce((a,c)=>a+Math.max(0,customerBalance(c.id,pid)),0))}</div>${detail}`;
}
function renderImports(){
  const previousType=$('#importType')?.value||'combined';
  const imports=state.imports.slice().sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  $('#importsView').innerHTML=`<div class="section-head"><div><h2>엑셀·이미지 업로드</h2><div class="muted">엑셀은 열을 직접 연결한 뒤 미리보기 후 반영합니다.</div></div></div>
  <div class="card"><div class="form-grid"><div class="field"><label>자료 유형</label><select id="importType"><option value="combined">판매·수금 일괄 (상품별 일일자료)</option><option value="sale">판매내역</option><option value="payment">수금내역</option><option value="return">반품내역</option><option value="customer">고객명단</option><option value="product">상품목록</option><option value="inventory">재고 입·출고</option><option value="summary">고객별 집계표</option><option value="image">이미지/영수증</option></select></div><div class="field" id="importPeriodField"><label>영업기간</label><select id="importPeriod">${state.periods.map(p=>`<option value="${p.id}" ${p.id===activePeriodId()?'selected':''}>${esc(p.name)}</option>`).join('')}</select></div><div class="field full" id="inventoryTemplateField" hidden><button type="button" id="inventoryTemplateButton" class="small">재고 엑셀 양식 다운로드</button><span class="muted">날짜 · 품목명 · 품목코드 · 입고수량 · 출고수량</span></div><div class="field full file-drop"><label>파일 선택</label><input id="importFile" type="file" accept=".xlsx,.xls,.csv,image/*"><div id="importFileHelp" class="muted" style="margin-top:8px">이미지는 품목별 구입 수량 표를 OCR로 판독한 뒤 검증 및 반영합니다. 인터넷 연결 필요.</div></div></div></div>
  <div id="importWorkspace" style="margin-top:12px"></div>
  <div class="section-head"><h3>업로드 기록</h3></div><div class="table-wrap"><table class="table"><thead><tr><th>등록일</th><th>유형</th><th>파일</th><th>영업기간</th><th>결과</th></tr></thead><tbody>${imports.length?imports.map(x=>`<tr><td>${dateLabel(x.createdAt.slice(0,10))}</td><td>${esc(x.typeLabel)}</td><td>${esc(x.fileName)}</td><td>${esc(periodName(x.periodId))}</td><td>${esc(x.result)}</td></tr>`).join(''):'<tr><td colspan="5" class="empty">업로드 기록이 없습니다.</td></tr>'}</tbody></table></div>`;
  const updateType=()=>{const inv=$('#importType').value==='inventory';$('#importPeriodField').hidden=inv;$('#inventoryTemplateField').hidden=!inv;$('#importFile').accept=inv?'.xlsx,.xls,.csv':'.xlsx,.xls,.csv,image/*';$('#importFileHelp').textContent=inv?'재고 입·출고 엑셀을 선택하세요. 판매내역과 독립적으로 누적됩니다.':'이미지는 품목별 구입 수량 표를 OCR로 판독한 뒤 검증 및 반영합니다. 인터넷 연결 필요.';};
  $('#importType').onchange=()=>{importContext=null;$('#importWorkspace').replaceChildren();$('#importFile').value='';updateType();};
  $('#inventoryTemplateButton').onclick=downloadInventoryTemplate;
  $('#importType').value=previousType;updateType();
 addExcelButton('importsView',()=>downloadXlsx('업로드기록',[{name:'업로드 기록',headers:['등록일시','유형','파일','영업기간','결과'],rows:imports.map(x=>[x.createdAt,x.typeLabel,x.fileName,x.periodId?periodName(x.periodId):'',x.result])}]));
}

function renderSettings(){
  $('#settingsView').innerHTML=`<div class="section-head"><div><h2>설정·백업</h2><div class="muted">Firebase 계정과 실시간 동기화되는 버전입니다.</div></div></div>
  <div class="grid">
    <div class="card"><h3>데이터 백업</h3><p class="muted">고객·판매·수금·반품·예정·메모 전체를 JSON 파일로 저장합니다.</p><div class="actions" style="justify-content:flex-start"><button class="primary" data-action="exportBackup">백업파일 내려받기</button><label><input id="backupFile" type="file" accept="application/json" style="display:none"><button type="button" data-action="chooseBackup">백업 불러오기</button></label></div></div>
    <div class="card"><h3>거래자료 초기화</h3><p class="muted">거래자료를 비우면 다른 기기에도 반영됩니다. 먼저 백업해 주세요.</p><button data-action="clearSample">모든 거래자료 비우기</button></div>
    <div class="danger-box"><strong>주의</strong><br>다른 기기에서 수정하면 자동으로 동기화됩니다. 인터넷이 끊기거나 저장 충돌이 발생했을 때는 변경 내용을 백업한 후 최신 자료를 다시 불러오세요.</div>
  </div>`;
}

function showView(view,render=true){ currentView=view; if(render)renderAll(); $$('.view').forEach(v=>v.classList.toggle('active',v.id===`${view}View`)); $$('.tabs button').forEach(b=>b.classList.toggle('active',b.dataset.view===view)); }

function openModal(title, body, {wide=false,saveText='',onSave=null}={}){
  $('#modalRoot').innerHTML=`<div class="modal-backdrop"><div class="modal ${wide?'wide':''}"><div class="modal-head"><h3>${title}</h3><button class="ghost" data-action="closeModal">✕</button></div><div class="modal-body">${body}</div><div class="modal-foot"><button data-action="closeModal">닫기</button>${saveText?`<button id="modalSave" class="primary">${saveText}</button>`:''}</div></div></div>`;
  if(saveText&&onSave) $('#modalSave').onclick=onSave;
  bindCustomerPhoneInputs();
  $$(moneyInputSelector).forEach(el=>el.value=formatAmountInput(el.value));
}
function closeModal(){ $('#modalRoot').innerHTML=''; }
function selectCustomerOptions(selected=''){ return currentPeriodCustomers().map(c=>`<option value="${c.id}" ${selected===c.id?'selected':''}>${esc(c.name)} (${esc(c.code||'코드없음')})</option>`).join(''); }
function selectProductOptions(selected=''){ return state.products.filter(p=>p.active!==false).map(p=>`<option value="${p.id}" ${selected===p.id?'selected':''}>${esc(p.name)}</option>`).join(''); }
function customerSearchField(base,selected='',label='고객 *'){
  const c=customer(selected); return `<div class="field search-field"><label>${label}</label><input id="${base}Search" autocomplete="off" value="${c?esc(c.name):''}" placeholder="고객명·코드·전화번호·주소 검색"><input id="${base}" type="hidden" value="${selected}"><div id="${base}Suggestions" class="suggestion-list"></div></div>`;
}
function productSearchField(base,selected='',label='상품 *'){
  const p=product(selected); return `<div class="field search-field"><label>${label}</label><input id="${base}Search" autocomplete="off" value="${p?esc(p.name):''}" placeholder="상품명·상품코드 검색"><input id="${base}" type="hidden" value="${selected}"><div id="${base}Suggestions" class="suggestion-list"></div></div>`;
}
function bindSearchField(base,items,getText,getSub,onSelect){
  const input=$(`#${base}Search`),hidden=$(`#${base}`),list=$(`#${base}Suggestions`); if(!input||!hidden||!list)return;
  const draw=()=>{const q=norm(input.value);const found=items().filter(x=>!q||norm(`${getText(x)} ${getSub(x)}`).includes(q)).slice(0,30);list.innerHTML=found.length?found.map(x=>`<button type="button" class="suggestion" data-value="${x.id}"><strong>${esc(getText(x))}</strong><span>${esc(getSub(x))}</span></button>`).join(''):`<div class="suggestion-empty">검색 결과 없음</div>`;list.classList.add('open');$$('.suggestion',list).forEach(b=>b.onmousedown=e=>{e.preventDefault();const x=items().find(i=>i.id===b.dataset.value);hidden.value=x.id;input.value=getText(x);list.classList.remove('open');if(onSelect)onSelect(x);});};
  input.onfocus=draw; input.oninput=()=>{hidden.value='';draw();}; input.onblur=()=>setTimeout(()=>list.classList.remove('open'),150);
}
function bindCustomerSearch(base,onSelect){bindSearchField(base,()=>currentPeriodCustomers(),c=>c.name,c=>`${c.code||'코드없음'} · ${c.phone||'전화없음'} · ${c.address||'주소없음'}`,onSelect);}
function bindProductSearch(base,onSelect){bindSearchField(base,()=>state.products.filter(p=>p.active!==false),p=>p.name,p=>`${p.code||'코드없음'} · ${money(p.price||0)}`,onSelect);}
function transactionMenuModal(customerId=''){
  openModal('거래 입력',`<div class="transaction-choice"><button class="choice-card" data-action="transactionSale" data-id="${customerId}"><strong>판매</strong><span>고객에게 판매한 상품 입력</span></button><button class="choice-card" data-action="transactionReturn" data-id="${customerId}"><strong>반품</strong><span>도착한 반품을 즉시 완료 처리</span></button><button class="choice-card" data-action="transactionReturnPlan" data-id="${customerId}"><strong>반품예정</strong><span>반품 약속일과 예정일 등록</span></button><button class="choice-card" data-action="transactionPayment" data-id="${customerId}"><strong>수금</strong><span>선입선출 또는 특정 판매건 수금</span></button><button class="choice-card" data-action="transactionPaymentPlan" data-id="${customerId}"><strong>수금예정</strong><span>수금 약속일과 예정일 등록</span></button></div>`,{wide:true});
}
function selectProductOptions(selected=''){ return state.products.filter(p=>p.active!==false).map(p=>`<option value="${p.id}" ${selected===p.id?'selected':''}>${esc(p.name)}</option>`).join(''); }

function addCustomerModal(){
  openModal('고객 등록',`<div class="form-grid"><div class="field"><label>고객명 *</label><input id="fCustomerName"></div><div class="field"><label>고객코드</label><input id="fCustomerCode"></div><div class="field"><label>전화번호</label><input id="fCustomerPhone"></div><div class="field"><label>고객주소</label><input id="fCustomerAddress"></div><div class="field"><label>고객 등록일 *</label><input id="fCustomerRegistrationDate" type="date" value="${today()}"></div><div class="field"><label>자동 영업기간</label><input id="fCustomerPeriod" readonly></div><div class="field"><label>상태</label><select id="fCustomerStatus"><option value="active">거래중</option><option value="dormant">휴면</option></select></div><div class="field full"><label>고객메모</label><textarea id="fCustomerMemo"></textarea></div></div>`,{saveText:'등록',onSave:()=>{
    const name=$('#fCustomerName').value.trim(),registrationDate=$('#fCustomerRegistrationDate').value; if(!name||!registrationDate)return toast('고객명과 등록일을 입력해 주세요.');
    const p=periodForDate(registrationDate); if(!p)return toast('연결할 영업기간이 없습니다.');
    const same=state.customers.filter(c=>norm(c.name)===norm(name)&&c.status!=='deleted');
    if(same.length){ const existing=same.map(c=>`${c.name} / 코드 ${c.code||'-'} / ${c.phone||'-'} / ${c.address||'-'}`).join('\n'); if(confirm(`같은 이름의 고객이 있습니다.\n${existing}\n\n같은 고객이면 [확인], 동명이인 신규 고객이면 [취소]를 누르세요.`)){const c=same[0];if(!state.periodCustomers.some(x=>x.periodId===p.id&&x.customerId===c.id))state.periodCustomers.push({periodId:p.id,customerId:c.id,active:true});saveState();closeModal();renderAll();toast('기존 고객을 해당 영업기간에 연결했습니다.');return;} if(!confirm('동명이인 신규 고객으로 등록할까요?'))return; }
    const c={id:uid('cus'),name,code:$('#fCustomerCode').value.trim(),phone:formatCustomerPhone($('#fCustomerPhone').value),address:$('#fCustomerAddress').value.trim(),memo:$('#fCustomerMemo').value.trim(),status:$('#fCustomerStatus').value,registrationDate,registrationPeriodId:p.id,statusHistory:[{id:uid('csh'),status:$('#fCustomerStatus').value,date:registrationDate,label:'고객 등록',memo:'',createdAt:new Date().toISOString()}],createdAt:today()};state.customers.push(c);state.periodCustomers.push({periodId:p.id,customerId:c.id,active:true});saveState();closeModal();renderAll();toast('고객을 등록했습니다.');
  }});
  const update=()=>{$('#fCustomerPeriod').value=periodForDate($('#fCustomerRegistrationDate').value)?.name||'해당 기간 없음';};$('#fCustomerRegistrationDate').onchange=update;update();
}
function addProductModal(){
  openModal('상품 등록',`<div class="form-grid"><div class="field"><label>상품명 *</label><input id="fProductName"></div><div class="field"><label>상품코드</label><input id="fProductCode"></div><div class="field"><label>상품가격</label><input id="fProductPrice" inputmode="numeric" placeholder="예: 398000"></div><div class="field full"><label>상품메모</label><textarea id="fProductMemo"></textarea></div></div>`,{saveText:'등록',onSave:()=>{const name=$('#fProductName').value.trim();if(!name)return toast('상품명을 입력해 주세요.');state.products.push({id:uid('prod'),name,code:$('#fProductCode').value.trim(),price:num($('#fProductPrice').value),memo:$('#fProductMemo').value.trim(),active:true,status:'active',statusHistory:[{id:uid('psh'),status:'active',date:today(),label:'상품 등록',memo:'',createdAt:new Date().toISOString()}]});saveState();closeModal();renderAll();toast('상품을 등록했습니다.');}});
}
function saleModal(customerId=''){
  if(!currentPeriodCustomers().length)return toast('먼저 고객을 등록해 주세요.'); if(!state.products.length)return toast('먼저 상품을 등록해 주세요.');
  openModal('판매 입력',`<div class="form-grid">${customerSearchField('fSaleCustomer',customerId)}<div class="field"><label>판매일 *</label><input id="fSaleDate" type="date" value="${today()}"></div>${productSearchField('fSaleProduct')}<div class="field"><label>판매금액 *</label><input id="fSaleAmount" inputmode="numeric" placeholder="예: 398000"></div><div class="field"><label>수량</label><input id="fSaleQty" type="number" min="1" value="1"></div><div class="field"><label>단가</label><input id="fSaleUnit" inputmode="numeric"></div><div class="field full"><label>비고</label><input id="fSaleMemo"></div></div>`,{saveText:'판매 반영',onSave:()=>{const cid=$('#fSaleCustomer').value,date=$('#fSaleDate').value,productId=$('#fSaleProduct').value,amount=num($('#fSaleAmount').value);if(!cid||!date||!productId||amount<=0)return toast('고객·상품·판매일·판매금액을 확인해 주세요.');const pr=product(productId);state.sales.push({id:uid('sale'),periodId:activePeriodId(),customerId:cid,date,productId,productName:pr?.name||'',qty:num($('#fSaleQty').value)||1,unitPrice:num($('#fSaleUnit').value),amount,memo:$('#fSaleMemo').value.trim(),createdAt:today()});saveState();closeModal();renderAll();toast('판매를 반영했습니다.');}});
  bindCustomerSearch('fSaleCustomer'); bindProductSearch('fSaleProduct',pr=>{const qty=num($('#fSaleQty').value)||1;$('#fSaleUnit').value=formatAmountInput(pr.price||'');$('#fSaleAmount').value=formatAmountInput((pr.price||0)*qty||'');});
  $('#fSaleQty').oninput=()=>{const pr=product($('#fSaleProduct').value),q=num($('#fSaleQty').value)||1;if(pr?.price){$('#fSaleUnit').value=formatAmountInput(pr.price);$('#fSaleAmount').value=formatAmountInput(pr.price*q);}};
}
function paymentModal(customerId=''){
  if(!currentPeriodCustomers().length)return toast('먼저 고객을 등록해 주세요.');
  openModal('수금 입력',`<div class="form-grid">${customerSearchField('fPayCustomer',customerId)}<div class="field"><label>입금일 *</label><input id="fPayDate" type="date" value="${today()}"></div><div class="field"><label>입금금액 *</label><input id="fPayAmount" inputmode="numeric"></div><div class="field"><label>입금수단</label><select id="fPayMethod"><option>계좌이체</option><option>현금</option><option>카드</option><option>기타</option></select></div><div class="field full"><label>반영 방식</label><div class="radio-row"><label><input type="radio" name="payMode" value="fifo" checked> 선입선출</label><label><input type="radio" name="payMode" value="specific"> 특정 판매건 지정</label></div></div><div id="allocationBox" class="field full"></div><div class="field full"><label>비고</label><input id="fPayMemo"></div></div>`,{saveText:'수금 반영',onSave:()=>savePaymentFromForm()});
  const refresh=()=>renderAllocationBox($('#fPayCustomer').value);bindCustomerSearch('fPayCustomer',refresh);$$('input[name="payMode"]').forEach(x=>x.onchange=refresh);refresh();
}
function renderAllocationBox(customerId){
  const mode=$('input[name="payMode"]:checked')?.value||'fifo'; const box=$('#allocationBox'); if(!box)return;
  if(mode==='fifo'){box.innerHTML='<div class="help">가장 오래된 미수 판매건부터 자동으로 수금액이 배정됩니다.</div>';return;}
  const open=customerSales(customerId,activePeriodId()).filter(s=>saleOutstanding(s)>0).sort((a,b)=>a.date.localeCompare(b.date));
  box.innerHTML=`<label>판매건별 배정금액</label><div class="check-list">${open.length?open.map(s=>`<div class="allocation-row"><input type="checkbox" class="alloc-check" data-id="${s.id}"><div>${dateLabel(s.date)} · ${esc(s.productName)}</div><div class="align-right">미수 ${money(saleOutstanding(s))}</div><input class="alloc-amount" data-id="${s.id}" inputmode="numeric" placeholder="배정액" disabled></div>`).join(''):'<div class="empty">미수 판매건이 없습니다.</div>'}</div><div class="muted">입금액보다 적게 배정한 차액은 초과수금/선수금으로 남습니다.</div>`;
  $$('.alloc-check',box).forEach(ch=>ch.onchange=()=>{$(`.alloc-amount[data-id="${ch.dataset.id}"]`,box).disabled=!ch.checked;});
}
function savePaymentFromForm(){
  const customerId=$('#fPayCustomer').value,date=$('#fPayDate').value,amount=num($('#fPayAmount').value),mode=$('input[name="payMode"]:checked').value;if(!customerId||!date||amount<=0)return toast('고객·입금일·입금금액을 확인해 주세요.');
  let allocations=[];
  if(mode==='fifo') allocations=allocateFIFO(customerId,amount,activePeriodId());
  else {
    for(const ch of $$('.alloc-check:checked')){const s=state.sales.find(x=>x.id===ch.dataset.id);const a=num($(`.alloc-amount[data-id="${ch.dataset.id}"]`).value);if(a>0)allocations.push({saleId:s.id,amount:Math.min(a,saleOutstanding(s))});}
    const total=allocations.reduce((a,x)=>a+x.amount,0);if(total>amount)return toast('판매건 배정합계가 입금액보다 큽니다.');
  }
  state.payments.push({id:uid('pay'),periodId:activePeriodId(),customerId,date,amount,method:$('#fPayMethod').value,allocationMode:mode,allocations,memo:$('#fPayMemo').value.trim(),createdAt:today()});completeSingleOpenNote(customerId,'수금',date);saveState();closeModal();renderAll();toast('수금을 반영했습니다.');
}
function paymentPlanModal(customerId='', edit=null){
  if(!currentPeriodCustomers().length)return toast('먼저 고객을 등록해 주세요.'); const x=edit||{};
  openModal(edit?'수금예정 수정':'수금예정 등록',`<div class="form-grid">${customerSearchField('fPlanCustomer',x.customerId||customerId)}<div class="field"><label>예정 등록일 *</label><input id="fPlanRegister" type="date" value="${x.registerDate||today()}"></div><div class="field"><label>수금예정일 *</label><input id="fPlanDue" type="date" value="${x.dueDate||today()}"></div><div class="field"><label>수금예정액 *</label><input id="fPlanAmount" inputmode="numeric" value="${x.amount||''}"></div><div class="field"><label>반영 방식</label><select id="fPlanMode"><option value="fifo" ${x.allocationMode!=='specific'?'selected':''}>선입선출</option><option value="specific" ${x.allocationMode==='specific'?'selected':''}>특정 판매건 지정</option></select></div><div class="field"><label>특정 판매건</label><select id="fPlanTarget"></select></div><div class="field full"><label>메모</label><input id="fPlanMemo" value="${esc(x.memo||'')}"></div></div>`,{saveText:edit?'수정':'예정 등록',onSave:()=>{const cid=$('#fPlanCustomer').value,registerDate=$('#fPlanRegister').value,dueDate=$('#fPlanDue').value,amount=num($('#fPlanAmount').value),allocationMode=$('#fPlanMode').value,targetSaleId=allocationMode==='specific'?$('#fPlanTarget').value:'';if(!cid||!registerDate||!dueDate||amount<=0)return toast('필수값을 확인해 주세요.');if(allocationMode==='specific'&&!targetSaleId)return toast('특정 판매건을 선택해 주세요.');if(edit){Object.assign(edit,{registerDate,dueDate,amount,allocationMode,targetSaleId,memo:$('#fPlanMemo').value.trim()});}else state.paymentPlans.push({id:uid('plan'),periodId:activePeriodId(),customerId:cid,registerDate,dueDate,originalDueDate:dueDate,completionDate:'',amount,status:'scheduled',allocationMode,targetSaleId,memo:$('#fPlanMemo').value.trim()});saveState();closeModal();renderAll();toast(edit?'수정했습니다.':'수금예정을 등록했습니다.');}});
  const refresh=()=>{const cid=$('#fPlanCustomer').value;const open=customerSales(cid,activePeriodId()).filter(s=>saleOutstanding(s)>0);$('#fPlanTarget').innerHTML=`<option value="">선택</option>${open.map(s=>`<option value="${s.id}" ${x.targetSaleId===s.id?'selected':''}>${dateLabel(s.date)} · ${esc(s.productName)} · ${money(saleOutstanding(s))}</option>`).join('')}`;$('#fPlanTarget').disabled=$('#fPlanMode').value!=='specific';};bindCustomerSearch('fPlanCustomer',refresh);$('#fPlanMode').onchange=refresh;refresh();
}
function returnPickerModal(mode='scheduled',customerId=''){
  openModal(mode==='completed'?'반품 입력':'반품예정 입력',`<div class="form-grid">${customerSearchField('fReturnPickCustomer',customerId)}<div class="field full"><label>판매상품 검색</label><input id="fReturnSaleSearch" placeholder="상품명 한두 글자 입력"></div><div class="field full"><label>반품할 판매건 *</label><div id="fReturnSaleList" class="check-list"></div></div></div>`,{saveText:'선택',onSave:()=>{const saleId=$('input[name="returnSaleChoice"]:checked')?.value;if(!saleId)return toast('반품할 판매건을 선택해 주세요.');closeModal();returnModal(saleId,null,mode);}});
  const draw=()=>{const cid=$('#fReturnPickCustomer').value,q=norm($('#fReturnSaleSearch').value);const sales=customerSales(cid,activePeriodId()).filter(s=>Math.max(0,num(s.amount)-completedReturnsForSale(s.id)-scheduledReturnsForSale(s.id))>0&&(!q||norm(s.productName).includes(q))).sort((a,b)=>a.date.localeCompare(b.date));$('#fReturnSaleList').innerHTML=sales.length?sales.map(s=>`<label class="check-row"><span><strong>${esc(s.productName)}</strong><span class="muted"> · ${dateLabel(s.date)} · 가능 ${money(Math.max(0,num(s.amount)-completedReturnsForSale(s.id)-scheduledReturnsForSale(s.id)))}</span></span><input type="radio" name="returnSaleChoice" value="${s.id}"></label>`).join(''):'<div class="empty">반품 가능한 판매건이 없습니다.</div>';};
  bindCustomerSearch('fReturnPickCustomer',draw);$('#fReturnSaleSearch').oninput=draw;draw();
}
function returnModal(saleId, edit=null, forcedWhen=''){
  const s=state.sales.find(x=>x.id===saleId); if(!s)return;
  const available=Math.max(0,num(s.amount)-completedReturnsForSale(s.id)-(edit?0:scheduledReturnsForSale(s.id))); const x=edit||{}; const initial=forcedWhen||'scheduled';
  openModal(edit?'반품예정 수정':'반품 처리',`<div class="help"><strong>${esc(customer(s.customerId)?.name||'-')}</strong> · ${dateLabel(s.date)} · ${esc(s.productName)} · 판매 ${money(s.amount)}<br>현재 추가 반품 가능액 ${money(available)}</div><div class="form-grid" style="margin-top:12px"><div class="field full"><label>처리 방식</label><div class="radio-row"><label><input type="radio" name="returnWhen" value="scheduled" ${initial==='scheduled'?'checked':''} ${edit||forcedWhen?'disabled':''}> 반품예정 등록</label><label><input type="radio" name="returnWhen" value="completed" ${initial==='completed'?'checked':''} ${edit||forcedWhen?'disabled':''}> 즉시 반품완료</label></div></div><div class="field"><label>반품 구분</label><select id="fReturnType"><option value="full" ${x.returnType==='full'?'selected':''}>전체반품</option><option value="partial" ${x.returnType!=='full'?'selected':''}>부분반품</option></select></div><div class="field"><label>반품금액</label><input id="fReturnAmount" inputmode="numeric" value="${x.amount||available}"></div><div class="field"><label>반품 얘기/등록일 *</label><input id="fReturnRegister" type="date" value="${x.registerDate||today()}"></div><div class="field" id="returnDueField"><label>반품예정일 *</label><input id="fReturnDue" type="date" value="${x.dueDate||today()}"></div><div class="field" id="returnCompleteField" style="display:none"><label>실제 반품완료일 *</label><input id="fReturnComplete" type="date" value="${today()}"></div><div class="field full"><label>메모</label><input id="fReturnMemo" value="${esc(x.memo||'')}"></div></div>`,{saveText:edit?'수정':'반영',onSave:()=>{const when=edit?'scheduled':($('input[name="returnWhen"]:checked')?.value||initial),returnType=$('#fReturnType').value,amount=num($('#fReturnAmount').value),registerDate=$('#fReturnRegister').value,dueDate=$('#fReturnDue').value,completionDate=$('#fReturnComplete').value;if(amount<=0||amount>available)return toast(`반품금액은 1원 이상 ${money(available)} 이하여야 합니다.`);if(!registerDate)return toast('등록일을 입력해 주세요.');if(when==='scheduled'&&!dueDate)return toast('반품예정일을 입력해 주세요.');if(when==='completed'&&!completionDate)return toast('완료일을 입력해 주세요.');if(edit){Object.assign(edit,{returnType,amount,registerDate,dueDate,memo:$('#fReturnMemo').value.trim()});}else state.returns.push({id:uid('ret'),saleId:s.id,periodId:s.periodId,customerId:s.customerId,registerDate,dueDate:when==='completed'?completionDate:dueDate,originalDueDate:when==='completed'?completionDate:dueDate,completionDate:when==='completed'?completionDate:'',amount,returnType,status:when==='completed'?'completed':'scheduled',productName:s.productName,memo:$('#fReturnMemo').value.trim()});if(when==='completed')completeSingleOpenNote(s.customerId,'반품',completionDate);saveState();closeModal();renderAll();toast(when==='completed'?'반품 완료를 반영했습니다.':'반품예정을 등록했습니다.');}});
  const sync=()=>{const when=edit?'scheduled':($('input[name="returnWhen"]:checked')?.value||initial);$('#returnDueField').style.display=when==='scheduled'?'flex':'none';$('#returnCompleteField').style.display=when==='completed'?'flex':'none';if($('#fReturnType').value==='full')$('#fReturnAmount').value=formatAmountInput(available);$('#fReturnAmount').disabled=$('#fReturnType').value==='full';};$$('input[name="returnWhen"]').forEach(x=>x.onchange=sync);$('#fReturnType').onchange=sync;sync();
}
function noteModal(customerId='',edit=null){
  const x=edit||{};
  openModal(edit?'메모 수정':'메모 등록',`<div class="form-grid">${customerSearchField('fNoteCustomer',x.customerId||customerId)}<div class="field"><label>메모 입력일 *</label><input id="fNoteDate" type="date" value="${x.date||today()}"></div><div class="field"><label>유형</label><select id="fNoteType">${['수금','판매','반품','기타'].map(v=>`<option ${x.type===v?'selected':''}>${v}</option>`).join('')}</select></div><div class="field"><label>예정일</label><input id="fNoteDue" type="date" value="${x.dueDate||''}"></div><div class="field"><label>처리상태</label><select id="fNoteDone"><option value="false" ${!x.done?'selected':''}>미완료</option><option value="true" ${x.done?'selected':''}>완료</option></select></div><div class="field full"><label>메모 *</label><textarea id="fNoteContent">${esc(x.content||'')}</textarea></div></div>`,{saveText:edit?'수정':'등록',onSave:()=>{const cid=$('#fNoteCustomer').value,date=$('#fNoteDate').value,dueDate=$('#fNoteDue').value,content=$('#fNoteContent').value.trim(),done=$('#fNoteDone').value==='true';if(!cid||!date||!content)return toast('고객·입력일·메모를 입력해 주세요.');const obj={periodId:activePeriodId(),customerId:cid,date,type:$('#fNoteType').value,content,dueDate,originalDueDate:x.originalDueDate||dueDate,completionDate:done?(x.completionDate||today()):'',done,status:done?'completed':(dueDate?'scheduled':'open'),createdAt:x.createdAt||today()};if(edit)Object.assign(edit,obj);else state.notes.push({id:uid('note'),...obj});saveState();closeModal();renderAll();toast(edit?'메모를 수정했습니다.':'메모를 등록했습니다.');}});
  bindCustomerSearch('fNoteCustomer');
}
function customerDetailModal(customerId){
  const c=customer(customerId);if(!c)return;const balance=customerBalance(c.id),oldest=oldestUnpaid(c.id),events=[],notes=state.notes.filter(x=>x.customerId===c.id).sort((a,b)=>b.date.localeCompare(a.date));
  for(const s of state.sales.filter(x=>x.customerId===c.id))events.push({date:s.date,kind:'sale',obj:s}); for(const p of state.payments.filter(x=>x.customerId===c.id))events.push({date:p.date,kind:'payment',obj:p}); for(const r of state.returns.filter(x=>x.customerId===c.id))events.push({date:r.status==='completed'?r.completionDate:r.dueDate,kind:'return',obj:r}); for(const p of state.paymentPlans.filter(x=>x.customerId===c.id))events.push({date:p.status==='completed'?p.completionDate:p.dueDate,kind:'plan',obj:p});
  events.sort((a,b)=>b.date.localeCompare(a.date));
  openModal(`${esc(c.name)} 거래내역`,`<div class="customer-hero"><div class="mini-card"><div class="label">고객</div><div class="value">${esc(c.name)}</div><div class="muted">${esc(c.code||'-')} · ${esc(c.phone||'-')}</div></div><div class="mini-card"><div class="label">누적잔액</div><div class="value ${balance<0?'negative':''}">${money(balance)}</div></div><div class="mini-card"><div class="label">가장 오래된 미수</div><div class="value">${oldest?dateLabel(oldest.date):'-'}</div></div><div class="mini-card"><div class="label">미수 경과</div><div class="value">${oldest?`${daysBetween(oldest.date)}일`:'-'}</div></div></div>
  <div class="customer-info"><div><span>주소</span><strong>${esc(c.address||'-')}</strong></div><div><span>고객 등록일</span><strong>${dateLabel(c.registrationDate)}</strong></div><div><span>등록 영업기간</span><strong>${esc(periodName(c.registrationPeriodId))}</strong></div><div class="full"><span>고객메모</span><strong>${esc(c.memo||'-')}</strong></div></div>
  <div class="actions" style="justify-content:flex-start;margin:14px 0"><button class="primary" data-action="transactionForCustomer" data-id="${c.id}">＋ 거래 입력</button><button data-action="noteForCustomer" data-id="${c.id}">＋ 메모</button></div>
  <div class="section-head"><h3>고객 메모</h3><span class="muted">${notes.length}건</span></div><div class="card compact-card">${notes.length?`<div class="list">${notes.map(n=>`<div class="list-item"><div class="main"><div class="title"><span class="badge note">${esc(n.type)}</span> ${n.done?'<span class="badge completed">완료</span>':n.dueDate?statusBadge(n):''}</div><div class="sub">입력 ${dateLabel(n.date)}${n.dueDate?` · 예정 ${dateLabel(n.dueDate)}`:''} · ${esc(n.content)}</div></div><button class="small" data-action="editNote" data-id="${n.id}">수정</button></div>`).join('')}</div>`:'<div class="empty">등록된 메모가 없습니다.</div>'}</div>
  <div class="section-head"><h3>판매·수금·반품 내역</h3></div><div class="help" style="margin-bottom:12px">판매상품명을 누르면 전체반품·부분반품·반품예정을 등록할 수 있습니다.</div><div class="timeline">${events.length?events.map(renderTimeline).join(''):'<div class="empty">거래내역이 없습니다.</div>'}</div>`,{wide:true});
}
function renderTimeline(e){const x=e.obj;if(e.kind==='sale'){const rem=saleOutstanding(x),paid=allocatedToSale(x.id),ret=completedReturnsForSale(x.id);return `<div class="timeline-item sale"><div class="timeline-top"><div><div class="timeline-title"><span class="badge sale">판매</span> <button class="sale-link" data-action="returnForSale" data-id="${x.id}">${esc(x.productName)}</button></div><div class="timeline-meta">${dateLabel(x.date)} · ${esc(periodName(x.periodId))}</div></div><div class="align-right"><strong>${money(x.amount)}</strong><div class="muted">수금 ${money(paid)} · 반품 ${money(ret)} · 미수 ${money(rem)}</div></div></div></div>`;}
if(e.kind==='payment')return `<div class="timeline-item payment"><div class="timeline-top"><div><div class="timeline-title"><span class="badge payment">수금</span> ${esc(x.method||'')}</div><div class="timeline-meta">${dateLabel(x.date)} · ${x.allocationMode==='fifo'?'선입선출':'특정 판매건 지정'} · ${esc(periodName(x.periodId))}</div></div><strong>${money(x.amount)}</strong></div></div>`;
if(e.kind==='return')return `<div class="timeline-item return"><div class="timeline-top"><div><div class="timeline-title"><span class="badge return">반품${x.status==='scheduled'?'예정':''}</span> ${esc(x.productName)}</div><div class="timeline-meta">등록 ${dateLabel(x.registerDate)} · ${x.status==='completed'?`완료 ${dateLabel(x.completionDate)}`:`예정 ${dateLabel(x.dueDate)}`} · ${x.returnType==='full'?'전체':'부분'}</div></div><div class="align-right"><strong>${money(x.amount)}</strong><div>${statusBadge(x)}</div></div></div>${x.status==='scheduled'?`<div class="actions" style="margin-top:8px"><button class="small primary" data-action="completeDue" data-kind="returnPlan" data-id="${x.id}">완료</button><button class="small" data-action="editDue" data-kind="returnPlan" data-id="${x.id}">수정</button></div>`:''}</div>`;
return `<div class="timeline-item plan"><div class="timeline-top"><div><div class="timeline-title"><span class="badge note">수금예정</span></div><div class="timeline-meta">등록 ${dateLabel(x.registerDate)} · ${x.status==='completed'?`완료 ${dateLabel(x.completionDate)}`:`예정 ${dateLabel(x.dueDate)}`}</div></div><div class="align-right"><strong>${money(x.amount)}</strong><div>${statusBadge(x)}</div></div></div>${x.status==='scheduled'?`<div class="actions" style="margin-top:8px"><button class="small primary" data-action="completeDue" data-kind="paymentPlan" data-id="${x.id}">완료</button><button class="small" data-action="editDue" data-kind="paymentPlan" data-id="${x.id}">수정</button></div>`:''}</div>`;}
function completeDue(kind,id){
  const item=kind==='paymentPlan'?state.paymentPlans.find(x=>x.id===id):kind==='returnPlan'?state.returns.find(x=>x.id===id):state.notes.find(x=>x.id===id);if(!item)return;
  if(kind==='notePlan'){
    openModal('메모예정 완료',`<div class="help">기존 예정일은 <strong>${dateLabel(item.dueDate)}</strong>입니다.<br>실제 완료일로 예정일을 변경하고 완료 처리할 수 있습니다.</div><div class="field" style="margin-top:12px"><label>실제 완료일 *</label><input id="fCompleteDate" type="date" value="${today()}"></div>`,{saveText:'완료 처리',onSave:()=>{const d=$('#fCompleteDate').value;if(!d)return toast('완료일을 입력해 주세요.');item.originalDueDate=item.originalDueDate||item.dueDate;item.dueDate=d;item.completionDate=d;item.done=true;item.status='completed';saveState();closeModal();renderAll();toast('예정일을 완료일로 변경하고 완료 처리했습니다.');}});return;
  }
  const title=kind==='paymentPlan'?'수금예정 완료':'반품예정 완료';
  openModal(title,`<div class="help">기존 예정일은 <strong>${dateLabel(item.dueDate)}</strong>입니다.<br>실제 완료일을 입력하면 <strong>예정일도 완료일로 변경</strong>되고, 기존 예정일은 이력으로 보존됩니다.</div><div class="form-grid" style="margin-top:12px"><div class="field"><label>실제 완료일 *</label><input id="fCompleteDate" type="date" value="${today()}"></div><div class="field"><label>실제 완료금액 *</label><input id="fCompleteAmount" inputmode="numeric" value="${item.amount}"></div></div>`,{saveText:'완료 처리',onSave:()=>{const completionDate=$('#fCompleteDate').value,amount=num($('#fCompleteAmount').value);if(!completionDate||amount<=0)return toast('완료일과 금액을 확인해 주세요.');if(kind==='returnPlan'){const s=state.sales.find(x=>x.id===item.saleId),max=Math.max(0,num(s.amount)-completedReturnsForSale(s.id));if(amount>max)return toast(`반품 가능액 ${money(max)} 이하로 입력해 주세요.`);item.originalDueDate=item.originalDueDate||item.dueDate;item.dueDate=completionDate;item.completionDate=completionDate;item.amount=amount;item.status='completed';}else{item.originalDueDate=item.originalDueDate||item.dueDate;item.dueDate=completionDate;item.completionDate=completionDate;item.amount=amount;item.status='completed';let allocations=[];if(item.allocationMode==='specific'&&item.targetSaleId){const s=state.sales.find(x=>x.id===item.targetSaleId),use=s?Math.min(amount,saleOutstanding(s)):0;if(use>0)allocations=[{saleId:item.targetSaleId,amount:use}];}else allocations=allocateFIFO(item.customerId,amount,item.periodId);state.payments.push({id:uid('pay'),periodId:item.periodId,customerId:item.customerId,date:completionDate,amount,method:'예정완료',allocationMode:item.allocationMode||'fifo',allocations,memo:item.memo||'',sourcePlanId:item.id,createdAt:today()});}saveState();closeModal();renderAll();toast('예정일을 실제 완료일로 변경하고 완료 처리했습니다.');}});
}
function editDue(kind,id){const item=kind==='paymentPlan'?state.paymentPlans.find(x=>x.id===id):kind==='returnPlan'?state.returns.find(x=>x.id===id):state.notes.find(x=>x.id===id);if(!item)return;if(kind==='paymentPlan')paymentPlanModal(item.customerId,item);else if(kind==='returnPlan')returnModal(item.saleId,item);else noteModal(item.customerId,item);}
function showDueModal(){const items=dueItems();openModal('오늘·지연 예정내역',items.length?`<div class="list">${items.map(renderDueItem).join('')}</div>`:'<div class="empty">대상 내역이 없습니다.</div>',{wide:true});}
function showUnpaidWindowDetails(customerId){
  const c=customer(customerId),sum=customerSummary(c,activePeriodId());if(!c||!sum.oldest)return toast('미수 시작 판매건이 없습니다.');
  openModal(`${esc(c.name)} 미수기간 판매 상세`,`<div class="help">미수 시작일 ${dateLabel(sum.oldest.date)}부터 오늘까지 판매 ${sum.windowCount}건 · 총 ${money(sum.windowAmount)}</div><div class="table-wrap" style="margin-top:12px"><table class="table"><thead><tr><th>판매일</th><th>상품</th><th class="align-right">판매금액</th><th class="align-right">현재 미수</th></tr></thead><tbody>${sum.windowSales.map(s=>`<tr><td>${dateLabel(s.date)}</td><td><button class="sale-link" data-action="returnForSale" data-id="${s.id}">${esc(s.productName)}</button></td><td class="align-right">${money(s.amount)}</td><td class="align-right">${money(saleOutstanding(s))}</td></tr>`).join('')}</tbody></table></div>`,{wide:true});
}
function editPeriodModal(id){
  const p=state.periods.find(x=>x.id===id);if(!p)return;
  openModal('영업기간 수정',`<div class="form-grid"><div class="field full"><label>영업기간명 *</label><input id="editPeriodName" value="${esc(p.name)}"></div><div class="field"><label>시작일 *</label><input id="editPeriodStart" type="date" value="${esc(p.startDate)}"></div><div class="field"><label>${p.status==='closed'?'종료일 *':'종료예정일'}</label><input id="editPeriodEnd" type="date" value="${esc(p.endDate||'')}"></div></div><div class="help">기존 고객 및 거래내역은 그대로 유지됩니다.</div>`,{saveText:'저장',onSave:()=>{
    const name=$('#editPeriodName').value.trim(),startDate=$('#editPeriodStart').value,endDate=$('#editPeriodEnd').value;
    if(!name||!startDate||(p.status==='closed'&&!endDate))return toast('필수 항목을 입력해 주세요.');
    if(endDate&&endDate<startDate)return toast('종료일은 시작일보다 빠를 수 없습니다.');
    if(state.periods.some(x=>x.id!==id&&norm(x.name)===norm(name)))return toast('같은 영업기간명이 있습니다.');
    if(state.periods.some(x=>x.id!==id&&startDate<=(x.endDate||'9999-12-31')&&x.startDate<=(endDate||'9999-12-31')))return toast('다른 영업기간과 날짜가 겹칩니다.');
    const outside=state.sales.filter(x=>x.periodId===id&&(x.date<startDate||(endDate&&x.date>endDate))).length;
    if(outside&&!confirm(`변경한 기간 밖에 기존 판매 ${outside}건이 있습니다. 거래 소속은 그대로 유지하고 저장할까요?`))return;
    Object.assign(p,{name,startDate,endDate});saveState();closeModal();renderAll();toast('영업기간을 수정했습니다.');
  }});
}
function addPeriodModal(){
  const active=state.periods.find(p=>p.id===activePeriodId());
  openModal('새 영업기간',`<div class="form-grid"><div class="field"><label>영업기간명 *</label><input id="fPeriodName" value="${new Date().getFullYear()}-${state.periods.length+1} 영업기간"></div><div class="field"><label>시작일 *</label><input id="fPeriodStart" type="date" value="${today()}"></div><div class="field"><label>종료예정일</label><input id="fPeriodEnd" type="date"></div><div class="field full"><label>기존 고객 유지 선택</label><div class="check-list">${state.customers.filter(c=>c.status!=='deleted').map(c=>`<label class="check-row"><span><strong>${esc(c.name)}</strong><span class="muted"> · ${esc(c.code||'-')}</span></span><input type="checkbox" class="period-customer-check" value="${c.id}" ${active&&state.periodCustomers.some(x=>x.periodId===active.id&&x.customerId===c.id&&x.active)?'checked':''}></label>`).join('')}</div></div></div>`,{saveText:'새 기간 시작',onSave:()=>{const name=$('#fPeriodName').value.trim(),startDate=$('#fPeriodStart').value,endDate=$('#fPeriodEnd').value;if(!name||!startDate)return toast('기간명과 시작일을 입력해 주세요.');state.periods.forEach(p=>{if(p.status==='active'){p.status='closed';if(!p.endDate)p.endDate=addDays(startDate,-1);}});const p={id:uid('period'),name,startDate,endDate,status:'active',createdAt:today()};state.periods.push(p);$$('.period-customer-check:checked').forEach(ch=>state.periodCustomers.push({periodId:p.id,customerId:ch.value,active:true}));state.selectedPeriodId=p.id;saveState();closeModal();renderAll();toast('새 영업기간을 시작했습니다.');}});
}

function ensureXlsx(){
  if(typeof XLSX!=='undefined') return Promise.resolve(true);
  return new Promise(resolve=>{
    const existing=document.getElementById('xlsxLoader');
    if(existing){existing.addEventListener('load',()=>resolve(true),{once:true});existing.addEventListener('error',()=>resolve(false),{once:true});return;}
    const script=document.createElement('script');script.id='xlsxLoader';script.src='https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js';script.onload=()=>resolve(true);script.onerror=()=>resolve(false);document.head.appendChild(script);setTimeout(()=>resolve(typeof XLSX!=='undefined'),12000);
  });
}
function parseOcr(text){
 const rows=[]; const dates=[]; const lines=text.replace(/[│|]/g,' ').replace(/(20\d{2})\s*[-./]\s*(\d{1,2})\s*[-./]\s*(\d{1,2})/g,(_,y,m,d)=>y+'-'+pad(m)+'-'+pad(d)).split(/\r?\n/); let rawProduct='';
 for(const line of lines){const footer=line.match(/^\s*(.*?)\s*0[.,]1\s*개/);if(footer)rawProduct=footer[1].trim(); const m=line.match(/^\s*(\d{5})\s+(.+?)\s+(20\d{2}[-./]\d{2}[-./]\d{2})\s+(.+)$/);if(!m)continue;const date=m[3].replace(/[./]/g,'-');dates.push(date);const phone=m[2].match(/\d{3,4}\s*-\s*\d{4}/);const name=m[2].replace(phone?.[0]||'\u0000','').trim();const tail=m[4].match(/^(.*?)\s+(\d[\d,]*)\s+(\d+)\s+(\d[\d,]*)\s+(\d[\d,]*)\s+(\d[\d,]*)\s*$/);if(tail)rows.push([m[1],name,phone?.[0]||'',date,tail[1],...tail.slice(2).map(v=>v.replace(/,/g,''))]);}
 const total=label=>{const m=text.match(new RegExp('(?:^|\\n)\\s*'+label.split('').join('\\s*')+'\\s*합\\s*계\\s*[:：]?\\s*([\\d,]+)'));return m?m[1].replace(/,/g,''):''};const count=text.match(/고객수\s*[:：]?\s*(\d+)/);return {rows,date:dates.sort().pop()||'',rawProduct,totals:[count?.[1]||'',total('수량'),total('금액'),total('입금'),total('미입금')]};
}
const cleanOcrProduct=s=>s.trim().replace(/\s*\*\s*\d+\s*$/,'').trim();
async function handleOcr(file,periodId){
 const url=URL.createObjectURL(file);openModal('이미지 판독',`<img src="${url}" style="max-width:100%;max-height:300px"><p id="ocrProgress">OCR 모듈 불러오는 중…</p><textarea id="ocrRaw" rows="8" placeholder="판독 원문 또는 직접 입력"></textarea><button id="ocrParse">표로 변환</button>`,{wide:true});const raw=$('#ocrRaw'),progress=$('#ocrProgress');$('#ocrParse').onclick=()=>ocrPreview(parseOcr(raw.value),file,periodId,url,raw.value);
 let worker;try{if(!window.Tesseract){await new Promise((resolve,reject)=>{const s=document.createElement('script');s.src='https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';s.onload=resolve;s.onerror=reject;document.head.appendChild(s);});}worker=await Tesseract.createWorker('kor+eng',1,{logger:m=>{progress.textContent=m.status+' '+Math.round((m.progress||0)*100)+'%';}});const result=await worker.recognize(file);raw.value=result.data.text;const parsed=parseOcr(raw.value);progress.textContent=parsed.rows.length?'판독 완료 · '+parsed.rows.length+'행 추출, 반드시 원본과 비교하세요.':'고객별 행을 읽지 못했습니다. 표 변환 결과를 반영하지 말고 엑셀 파일로 업로드하세요.';}catch(e){progress.textContent='자동 판독 실패: 인터넷 연결을 확인하거나 원문을 직접 입력하세요.';}finally{if(worker)await worker.terminate();}
}
function ocrPreview(data,file,periodId,url,raw){
 const cols=['코드','고객명','전화번호','등록일','반명','단가','수량','금액','입금','미입금'];const rowHtml=r=>`<tr>${cols.map((_,i)=>`<td><input ${[5,7,8,9].includes(i)?'data-money inputmode=numeric':''} style="width:${i===3?110:90}px" value="${esc([5,7,8,9].includes(i)?formatAmountInput(r[i]||''):r[i]||'')}"></td>`).join('')}<td><button class="ocrRemove">삭제</button></td></tr>`;
 openModal(data.excel?'엑셀 판매·수금 확인':'이미지 판독 확인',`${url?`<img src="${url}" style="max-width:100%;max-height:350px">`:""}<p>원본 상품명: ${esc(data.rawProduct)} · 기준일 무시 · 등록일 최댓값을 판매/수금일로 적용</p><label>상품명 <input id="ocrProduct" value="${esc(cleanOcrProduct(data.rawProduct))}"></label><p>${data.excel&&!data.fromOriginal?"엑셀 행 합계 (독립 원본 합계 없음) — 원본과 비교하세요":"원본 합계 (고객수 / 수량 / 판매 / 입금 / 미입금) — 반드시 확인"}</p><div id="ocrTotals" class="ocr-totals">${data.totals.map((v,i)=>`<label class="field">${['고객수','수량','판매','입금','미입금'][i]}<input value="${esc(v)}"></label>`).join('')}</div><div style="overflow:auto"><table><thead><tr>${cols.map(c=>`<th>${c}</th>`).join('')}<th></th></tr></thead><tbody id="ocrRows">${data.rows.map(rowHtml).join('')}</tbody></table></div><button id="ocrAdd">＋ 행</button><details><summary>판독 원문</summary><pre style="white-space:pre-wrap">${esc(raw)}</pre></details><p>신규 고객/상품은 다음 단계에서 확인합니다. 기존 동일 날짜·상품·고객 판매는 중복으로 차단합니다.</p>`,{wide:true,saveText:'검증 및 등록',onSave:()=>{
 const rows=$$('#ocrRows tr').map(tr=>[...tr.querySelectorAll('input')].map((el,i)=>[5,7,8,9].includes(i)?el.value.replace(/,/g,'').trim():el.value.trim()));const totals=$$('#ocrTotals input').map(i=>i.value.replace(/,/g,'').trim());const name=cleanOcrProduct($('#ocrProduct').value);const validDate=d=>/^20\d{2}-\d{2}-\d{2}$/.test(d)&&!isNaN(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d;const validNum=v=>/^\d+$/.test(v)&&Number.isSafeInteger(Number(v));if(!name||!rows.length||rows.some(r=>!/^\d{5}$/.test(r[0])||!r[1]||!validDate(r[3])||r.slice(5).some(v=>!validNum(v))||+r[6]<=0||+r[5]*+r[6]!==+r[7]||+r[7]-+r[8]!==+r[9]))return alert('고객코드, 날짜, 수량 및 금액 계산을 확인하세요.');const sums=[rows.length,...[6,7,8,9].map(i=>rows.reduce((a,r)=>a+Number(r[i]),0))];if(totals.some((v,i)=>!validNum(v)||+v!==sums[i]))return alert('원본 합계와 판독 합계가 다릅니다: '+sums.join(' / '));if(new Set(rows.map(r=>r[0])).size!==rows.length)return alert('중복 고객코드가 있습니다.');const date=rows.map(r=>r[3]).sort().pop();const p=state.periods.find(p=>p.id===periodId);if(!p||date<p.startDate||(p.endDate&&date>p.endDate))return alert('판매일이 선택한 영업기간 밖입니다.');ocrMatch(rows,name,date,file,periodId,data.rawProduct,url,data.excel);
 }});$('#ocrAdd').onclick=()=>$('#ocrRows').insertAdjacentHTML('beforeend',rowHtml([]));$('#ocrRows').onclick=e=>{if(e.target.classList.contains('ocrRemove'))e.target.closest('tr').remove();};
}
function ocrMatch(rows,name,date,file,periodId,rawProduct,url,isExcel=false,previous=null){
 const matches=state.products.filter(p=>norm(cleanOcrProduct(p.name))===norm(name));const choices=rows.map(r=>{const same=state.customers.filter(c=>String(c.code)===r[0]);const exact=same.filter(c=>norm(c.name)===norm(r[1])&&c.status!=='deleted');return {r,same,exact};});
 openModal('고객·상품 등록 확인',`<p>판매·수금일 ${date} · ${rows.length}건</p><label>상품 ${esc(name)} <select id="ocrProductMatch">${matches.filter(p=>p.active!==false&&!p.deleted).map(p=>`<option value="${esc(p.id)}">기존: ${esc(p.name)}</option>`).join('')}<option value="new" ${matches.length?'':'selected'}>신규 상품 등록: ${esc(name)}</option></select></label><div style="overflow:auto"><table><thead><tr><th>고객코드</th><th>고객명 / 전화 / 반명</th><th>연결 확인 <button type="button" id="ocrSelectNew" class="small">신규 일괄 선택</button></th></tr></thead><tbody>${choices.map(({r,same,exact},i)=>`<tr><td>${esc(r[0])}</td><td>${esc(r[1])} / ${esc(r[2])} / ${esc(r[4])}</td><td><select id="ocrC${i}">${exact.length===1?`<option value="${esc(exact[0].id)}">기존 고객 연결</option>`:`<option value="">선택 필요</option>${same.map(c=>`<option value="${esc(c.id)}">기존 코드: ${esc(c.name)} (${esc(c.phone)})</option>`).join('')}<option value="new">신규 고객 등록</option>`}</select>${same.length&&!exact.length?' ⚠ 코드·이름 불일치':''}${state.customers.some(c=>norm(c.name)===norm(r[1])&&String(c.code)!==r[0])?' ⚠ 동명이인/코드 변경 확인':''}</td></tr>`).join('')}</tbody></table></div><p class="muted">다음 단계에서 입금액이 있는 고객별로 당일 구매내역과 기존 미수내역을 확인하고 수금 배정을 선택합니다.</p>`,{wide:true,saveText:rows.some(r=>+r[8]>0)?'입금내역 확인':'최종 반영',onSave:()=>{
 const ids=rows.map((r,i)=>$('#ocrC'+i).value),pid=$('#ocrProductMatch').value;if(ids.some(x=>!x))return alert('모든 고객 연결을 선택하세요.');if(ids.some((id,i)=>id!=='new'&&norm(customer(id)?.name)!==norm(rows[i][1])))return alert('고객코드와 이름이 일치하지 않습니다. 기존 고객 또는 원본을 확인하고 수정해 주세요.');if(ids.some((id,i)=>id!=='new'&&customer(id)?.status==='deleted'))return alert('삭제된 고객은 먼저 복구하세요.');if(ids.some((id,i)=>id==='new'&&choices[i].same.length))return alert('이미 사용 중인 고객코드입니다. 기존 고객정보를 확인한 뒤 다시 시도하세요.');if(pid==='new'&&matches.length)return alert('같은 상품명이 이미 있습니다. 상품 상태를 확인하세요.');if(rows.some((r,i)=>state.sales.some(s=>s.periodId===periodId&&s.date===date&&(s.customerId===ids[i]||customer(s.customerId)?.code===r[0])&&norm(cleanOcrProduct(s.productName||product(s.productId)?.name||''))===norm(name))))return alert('같은 날짜·고객·상품 판매가 이미 있습니다. 중복 반영을 차단했습니다.');
 const base=state, draft=structuredClone(state),receipts=[];try{let p=draft.products.find(p=>p.id===pid);if(!p){p={id:uid('prod'),name,code:'',price:+rows[0][5],memo:'',active:true};draft.products.push(p);}rows.forEach((r,i)=>{let c=draft.customers.find(c=>c.id===ids[i]);if(!c){c={id:uid('cus'),code:r[0],name:r[1],phone:formatCustomerPhone(r[2]),address:'',memo:r[4]?'반명: '+r[4]:'',status:'active',registrationDate:r[3],registrationPeriodId:periodId,createdAt:today()};draft.customers.push(c);}if(!draft.periodCustomers.some(x=>x.periodId===periodId&&x.customerId===c.id))draft.periodCustomers.push({periodId,customerId:c.id,active:true});const sale={id:uid('sale'),periodId,customerId:c.id,date,productId:p.id,productName:p.name,qty:+r[6],unitPrice:+r[5],amount:+r[7],source:isExcel?'combinedExcel':'ocr',rawProduct,createdAt:today()};draft.sales.push(sale);if(+r[8])receipts.push({customerId:c.id,periodId,date,amount:+r[8],newSaleId:sale.id,method:isExcel?'엑셀 업로드':'이미지 업로드',source:isExcel?'combinedExcel':'ocr'});});
 const finish=payments=>{if(state!==base)return alert('최신 자료가 변경됐습니다. 다시 업로드해 주세요.');draft.payments.push(...payments);draft.imports.push({id:uid('imp'),typeLabel:isExcel?'엑셀 판매·수금':'이미지 판매·수금',fileName:file.name,periodId,result:rows.length+'행 반영 · 수금 '+payments.length+'건',createdAt:new Date().toISOString()});state=draft;if(url)URL.revokeObjectURL(url);closeModal();saveState();renderAll();};
 if(receipts.length){openImportPaymentReview(draft,receipts,finish,()=>ocrMatch(rows,name,date,file,periodId,rawProduct,url,isExcel,{ids,pid}));}else if(confirm('고객/상품 등록 및 판매 '+rows.length+'행을 반영할까요?'))finish([]);
 }catch(e){alert('반영 준비 실패: '+e.message);}
 }});
 if(previous){$('#ocrProductMatch').value=previous.pid;previous.ids.forEach((id,i)=>$('#ocrC'+i).value=id);}
 $('#ocrSelectNew').onclick=()=>{choices.forEach(({r,same},i)=>{if(!same.length&&!state.customers.some(c=>norm(c.name)===norm(r[1])))$('#ocrC'+i).value='new';});};
}

// All sales and customers in these imports are staged in a private draft.
// Nothing is written until each positive receipt has an explicit allocation decision.
function reviewSaleCandidates(draft, receipt){
 return draft.sales.filter(s=>s.customerId===receipt.customerId&&s.periodId===receipt.periodId&&s.date<=receipt.date)
  .sort((a,b)=>a.date.localeCompare(b.date)||a.id.localeCompare(b.id));
}
function evaluateImportPayments(draft,receipts,decisions){
 const working={...draft,payments:[...draft.payments]},results=[];
 function allocate(sales,amount){let left=amount;const allocations=[];for(const s of sales){const use=Math.min(left,saleOutstanding(s,working));if(use>0){allocations.push({saleId:s.id,amount:use});left-=use;}}return allocations;}
 receipts.forEach((receipt,i)=>{
  const decision=decisions[i]||{}, candidates=reviewSaleCandidates(draft,receipt);
  const available=Object.fromEntries(candidates.map(s=>[s.id,saleOutstanding(s,working)]));
  let allocations=[],error='';
  if(decision.mode==='new'&&receipt.newSaleId){
   allocations=allocate(candidates.filter(s=>s.id===receipt.newSaleId),receipt.amount);
  }else if(decision.mode==='today'){
   allocations=allocate(candidates.filter(s=>s.date===receipt.date),receipt.amount);
  }else if(decision.mode==='fifo'){
   // Exclude sales dated after the actual receipt, even when imported out of order.
   allocations=allocate(candidates,receipt.amount);
  }else if(decision.mode==='specific'){
   for(const [saleId,raw] of Object.entries(decision.amounts||{})){
    if(raw===''||raw==='0')continue;
    const clean=String(raw).replace(/,/g,'');const amount=Number(clean);
    if(!/^\d+$/.test(clean)||!Number.isSafeInteger(amount)||amount<=0||!Object.hasOwn(available,saleId)||amount>available[saleId]){error='판매건별 미수액 이내로 배정금액을 입력해 주세요.';break;}
    allocations.push({saleId,amount});
   }
   if(!error&&!allocations.length)error='배정할 판매건과 금액을 입력해 주세요.';
   if(!error&&allocations.reduce((a,x)=>a+x.amount,0)>receipt.amount)error='배정합계가 입금액보다 큽니다.';
  }else if(decision.mode==='credit'){
   allocations=[];
  }else error='수금 배정 방식을 선택해 주세요.';
  const allocated=allocations.reduce((a,x)=>a+x.amount,0),unallocated=receipt.amount-allocated;
  if(error){allocations=[];}
  const payment=error?null:{id:receipt.paymentId||'review_'+i,periodId:receipt.periodId,customerId:receipt.customerId,date:receipt.date,amount:receipt.amount,method:receipt.method,allocationMode:decision.mode==='fifo'?'fifo':'specific',allocations,source:receipt.source,createdAt:today()};
  if(payment)working.payments.push(payment);
  results.push({error,available,allocated:error?0:allocated,unallocated:error?receipt.amount:unallocated,payment});
 });
 return results;
}
function openImportPaymentReview(draft,receipts,onFinish,onBack=null){
 const decisions=receipts.map(()=>({mode:'',amounts:{}}));
 receipts.forEach(r=>r.paymentId=uid('pay'));
 const total=receipts.reduce((n,r)=>n+r.amount,0);
 const saleRows=(sales,i,allowInputs)=>sales.length?'<div class="pay-sale-list">'+sales.map(s=>{
  const outstanding=saleOutstanding(s,draft),fresh=s.id===receipts[i].newSaleId;
  return `<div class="pay-sale-row"><div><span>${esc(dateLabel(s.date))} · ${esc(s.productName||'-')}${fresh?' <span class="badge sale">이번 등록</span>':''}</span><div class="muted">수량 ${esc(s.qty??'-')} · 판매 ${money(s.amount)}</div></div><div class="pay-sale-remaining">미수 <strong data-review-rem="${i}" data-sale="${esc(s.id)}">${money(outstanding)}</strong></div>${allowInputs?`<div class="pay-specific" hidden><input type="text" inputmode="numeric" placeholder="배정액" aria-label="${esc(s.productName)} ${esc(s.date)} 배정액" data-review-amount="${i}" data-sale="${esc(s.id)}"></div>`:''}</div>`;
 }).join('')+'</div>':'<div class="muted">해당 내역 없음</div>';
 openModal('입금내역별 수금 배정',`<div class="pay-review-summary"><strong>입금 ${receipts.length}건 · 총 ${money(total)}</strong><span id="payReviewProgress" class="muted"></span></div><p class="muted">입금액이 있는 고객만 표시됩니다. 고객별로 당일 구매내역과 기존 미수를 보고 배정 방식을 선택하세요. 최종 반영 전에는 저장되지 않습니다.</p><div class="pay-review-list">${receipts.map((r,i)=>{
  const c=draft.customers.find(c=>c.id===r.customerId);
  const sales=reviewSaleCandidates(draft,r),sameDay=sales.filter(s=>s.date===r.date),older=sales.filter(s=>s.date<r.date&&saleOutstanding(s,draft)>0);
  return `<section class="pay-review-card"><div class="pay-review-head"><div><strong>${esc(c?.name||'-')}</strong> <span class="muted">${esc(c?.code||'-')}</span><div class="muted">입금일 ${dateLabel(r.date)}</div></div><div class="align-right"><span class="muted">입금액</span><br><strong class="pay-review-amount">${money(r.amount)}</strong></div></div>
  <div class="pay-review-section"><div class="pay-section-title">당일 구매내역 <span class="muted">${sameDay.length}건 · ${money(sameDay.reduce((a,s)=>a+num(s.amount),0))}</span></div>${saleRows(sameDay,i,true)}</div>
  <div class="pay-review-section"><div class="pay-section-title">이전 미수 판매건 <span class="muted">${older.length}건 · ${money(older.reduce((a,s)=>a+saleOutstanding(s,draft),0))}</span></div>${saleRows(older,i,true)}</div>
  <div class="field pay-review-mode"><label for="reviewMode${i}">수금 배정 방식 *</label><select id="reviewMode${i}" data-review-mode="${i}"><option value="">선택해 주세요</option>${r.newSaleId?'<option value="new">이번 상품 판매건</option>':''}${sameDay.length?'<option value="today">당일 구매건에 배정</option>':''}<option value="fifo">선입선출 (오래된 미수부터)</option><option value="specific">특정 판매건 · 금액 직접 지정</option><option value="credit">선수금 / 미배정 수금</option></select></div><div id="reviewStatus${i}" class="pay-review-status muted">배정 방식을 선택해 주세요.</div></section>`;
 }).join('')}</div><div id="payReviewTotals" class="pay-review-summary"></div>`,{wide:true,saveText:'최종 반영',onSave:()=>{
  const results=refresh();
  if(results.some(r=>r.error)){alert('모든 입금내역의 배정 방식을 확인해 주세요.');return;}
  const remainder=results.reduce((a,r)=>a+r.unallocated,0);
  if(!confirm((receipts.some(r=>r.newSaleId)?'판매내역 및 ':'')+'수금 '+receipts.length+'건을 반영할까요?'+(remainder?'\n미배정 수금 '+money(remainder)+'은 선수금으로 남습니다.':'')))return;
  onFinish(results.map(r=>r.payment));
 }});
 const refresh=()=>{
  const results=evaluateImportPayments(draft,receipts,decisions);
  results.forEach((r,i)=>{
   const status=$('#reviewStatus'+i);
   const details=r.payment?.allocations.map(a=>{const s=draft.sales.find(s=>s.id===a.saleId);return dateLabel(s?.date)+' '+(s?.productName||'')+' '+money(a.amount);})||[];
   status.textContent=r.error?r.error:'배정 '+money(r.allocated)+(details.length?' · '+details.join(' / '):'')+(r.unallocated?' · 미배정 '+money(r.unallocated):'');
   status.classList.toggle('negative',!!r.error&&!!decisions[i].mode);
   $$('[data-review-rem="'+i+'"]').forEach(el=>el.textContent=money(r.available[el.dataset.sale]??0));
   $$('[data-review-amount="'+i+'"]').forEach(el=>{el.parentElement.hidden=decisions[i].mode!=='specific';el.disabled=!(r.available[el.dataset.sale]>0)&&!el.value;});
  });
  const ready=results.filter(r=>!r.error).length,allocated=results.reduce((a,r)=>a+r.allocated,0),remainder=results.filter(r=>!r.error).reduce((a,r)=>a+r.unallocated,0);
  $('#payReviewProgress').textContent='배정 확인 '+ready+' / '+receipts.length+'건';
  $('#payReviewTotals').textContent='배정 '+money(allocated)+' · 미배정 '+money(remainder)+' · 확인 필요 '+(receipts.length-ready)+'건';
  $('#modalSave').disabled=ready!==receipts.length;
  return results;
 };
 $$('[data-review-mode]').forEach(el=>el.onchange=()=>{decisions[+el.dataset.reviewMode].mode=el.value;refresh();});
 $$('[data-review-amount]').forEach(el=>el.oninput=()=>{decisions[+el.dataset.reviewAmount].amounts[el.dataset.sale]=el.value.replace(/,/g,'').trim();refresh();});
 if(onBack){const b=document.createElement('button');b.type='button';b.textContent='이전';b.onclick=onBack;$('.modal-foot').prepend(b);}
 refresh();
}

// Standalone payment spreadsheets also use the same per-receipt review.
function stagePaymentImport(x,mapping){
 const draft=structuredClone(state),base=state,receipts=[];
 if(!mapping.date||!mapping.amount||(!mapping.customerName&&!mapping.customerCode))return alert('입금일, 입금액, 고객명 또는 고객코드를 연결해 주세요.');
 for(let i=0;i<x.rows.length;i++){
  const row=x.rows[i],v=k=>mapping[k]?row[mapping[k]]:'',amount=Number(String(v('amount')).replace(/[원,\s]/g,''));
  if(!Number.isSafeInteger(amount)||amount<0)return alert((i+2)+'행 입금액을 확인하세요.');
  if(!amount)continue;
  const name=String(v('customerName')||'').trim(),code=String(v('customerCode')||'').trim(),rawDate=v('date');
  if(!rawDate)return alert((i+2)+'행 입금일을 확인하세요.');
  const rawText=String(rawDate).trim(),match=rawText.match(/^(20\d{2})[-./]?(\d{1,2})[-./]?(\d{1,2})$/);
  const date=rawDate instanceof Date&&!isNaN(rawDate)?formatCell(rawDate):match?match[1]+'-'+pad(match[2])+'-'+pad(match[3]):'';
  if(!date||isNaN(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date)return alert((i+2)+'행 입금일을 YYYY-MM-DD 형식으로 확인하세요.');
  const period=draft.periods.find(p=>p.id===x.periodId);
  if(!period||date<period.startDate||(period.endDate&&date>period.endDate))return alert((i+2)+'행 입금일이 선택한 영업기간 밖입니다.');
  let candidates=code?draft.customers.filter(c=>String(c.code)===code):draft.customers.filter(c=>name&&norm(c.name)===norm(name));
  if(code&&!candidates.length&&/^\d{1,4}$/.test(code))candidates=draft.customers.filter(c=>String(c.code)===code.padStart(5,'0'));
  if(candidates.length!==1||candidates[0].status==='deleted'||(name&&norm(candidates[0].name)!==norm(name)))return alert((i+2)+'행 고객을 정확히 확인할 수 없습니다. 고객코드와 이름을 확인하고 신규 고객이면 먼저 등록해 주세요.');
  const c=candidates[0];
  if(!draft.periodCustomers.some(p=>p.periodId===x.periodId&&p.customerId===c.id))draft.periodCustomers.push({periodId:x.periodId,customerId:c.id,active:true});
  receipts.push({customerId:c.id,periodId:x.periodId,date,amount,method:'업로드',source:'import'});
 }
 if(!receipts.length)return alert('입금액이 있는 행이 없습니다.');
 receipts.sort((a,b)=>a.date.localeCompare(b.date));
 openImportPaymentReview(draft,receipts,payments=>{
  if(state!==base)return alert('최신 자료가 변경됐습니다. 다시 업로드해 주세요.');
  draft.payments.push(...payments);
  draft.imports.push({id:uid('imp'),typeLabel:'수금',fileName:x.file.name,periodId:x.periodId,result:'수금 '+payments.length+'건 반영',createdAt:new Date().toISOString()});
  state=draft;importContext=null;closeModal();saveState();renderAll();
 });
}

function combinedExcel(wb,rows){
 const headers=Object.keys(rows[0]);const find=(...names)=>headers.find(h=>names.some(n=>norm(n)===norm(h)));
 const code=find('고객코드','코드','회원코드'),name=find('고객명','회원명','이름'),phone=find('전화번호','연락처'),date=find('등록일')||find('판매일','거래일'),team=find('반명'),unit=find('단가','판매단가'),qty=find('수량'),amount=find('판매금액','금액'),paid=find('수금액','입금','입금액'),balance=find('미입금액','미입금','미수금'),prod=find('판매상품','상품명','품목명'),rawProd=find('원본 상품명');
 if(![code,name,date,unit,qty,amount,paid,prod].every(Boolean))throw new Error('고객코드·고객명·등록일/판매일·상품명·단가·수량·판매금액·수금액 열이 필요합니다. 첫 행에 열 이름을 배치해 주세요.');
 const val=(r,k)=>k?r[k]:'', digits=v=>String(v??'').replace(/[,\s원]/g,'').trim(), dt=v=>{if(v instanceof Date)return v.getFullYear()+'-'+pad(v.getMonth()+1)+'-'+pad(v.getDate());const m=String(v||'').trim().match(/^(20\d{2})[-./]?(\d{1,2})[-./]?(\d{1,2})$/);return m?m[1]+'-'+pad(m[2])+'-'+pad(m[3]):'';};
 const data=rows.map(r=>{const a=digits(val(r,amount)),p=digits(val(r,paid));let c=String(val(r,code)).trim();if(/^\d{1,4}$/.test(c))c=c.padStart(5,'0');return [c,String(val(r,name)).trim(),String(val(r,phone)).trim(),dt(val(r,date)),String(val(r,team)).trim(),digits(val(r,unit)),digits(val(r,qty)),a,p,balance?digits(val(r,balance)):a!==''&&p!==''?String(Number(a)-Number(p)):''];});
 const names=[...new Set(rows.map(r=>cleanOcrProduct(String(val(r,prod)))) )];if(names.length!==1||!names[0])throw new Error('상품별 일일자료는 한 상품씩 업로드해 주세요.');
 const totals=[data.length,...[6,7,8,9].map(i=>data.reduce((a,r)=>a+Number(r[i]),0))].map(String);
 let fromOriginal=false;const audit=wb.Sheets['합계검증'];
 if(audit){const original=[2,3,4,5,6].map(i=>String(audit['B'+i]?.v??''));if(original.every(v=>/^\d+$/.test(v))){totals.splice(0,5,...original);fromOriginal=true;}}
 return {rows:data,rawProduct:String(val(rows[0],rawProd)||names[0]),totals,excel:true,fromOriginal};
}
async function handleImportFile(file){
  const type=$('#importType').value,periodId=$('#importPeriod').value;if(!file)return;
  if(type==='inventory'&&file.type.startsWith('image/'))return toast('재고 자료는 엑셀 파일로 올려주세요.');
  if(type==='image'||file.type.startsWith('image/')){
    if(!file.type.startsWith('image/'))return toast('이미지 파일을 선택하세요.');return handleOcr(file,periodId);
  }
  const loaded=await ensureXlsx(); if(!loaded||typeof XLSX==='undefined')return toast('엑셀 모듈을 불러오지 못했습니다. 인터넷 연결을 확인해 주세요.');
  const buf=await file.arrayBuffer(); const wb=XLSX.read(buf,{type:'array',cellDates:true}); const ws=wb.Sheets[wb.SheetNames[0]]; const rows=XLSX.utils.sheet_to_json(ws,{defval:''}); if(!rows.length)return toast('읽을 행이 없습니다.');
  if(type==='combined'){try{const parsed=combinedExcel(wb,rows);ocrPreview(parsed,file,periodId,'','엑셀 첫 번째 시트에서 불러왔습니다.');}catch(e){alert(e.message);}return;}
  importContext={file,type,periodId,rows,headers:Object.keys(rows[0])};renderImportWorkspace();
}
const inventoryImportFields=[
 ['date','입·출고일'],['name','품목명'],['code','품목코드'],['unit','단위'],
 ['incoming','입고수량'],['outgoing','출고수량'],['direction','구분 (입고/출고)'],['quantity','수량'],['memo','메모']
];
function guessInventoryHeader(key,headers){
 const synonyms={date:['날짜','일자','거래일','입출고일','입출고일자','입고일','출고일','등록일'],name:['품목명','품목','상품명','상품','제품명','제품','물품명'],code:['품목코드','상품코드','제품코드','코드'],unit:['단위','수량단위'],incoming:['입고수량','입고량','입고','입고수'],outgoing:['출고수량','출고량','출고','출고수'],direction:['구분','입출고구분','입출고','유형','입고출고'],quantity:['수량','입출고수량','수량합계'],memo:['메모','비고','적요','내용']};
 const normalize=s=>String(s||'').replace(/[\s\-·ㆍ/._()]/g,'').toLowerCase();
 return headers.find(h=>synonyms[key].some(n=>normalize(h)===normalize(n)))||'';
}
function renderInventoryImportWorkspace(x){
 $('#importWorkspace').innerHTML=`<div class="card"><h3>재고 엑셀 열 연결</h3><p class="muted">품목마다 입고·출고수량을 같은 행에 넣거나, 구분과 수량으로 행을 나누어 입력할 수 있습니다. 재고는 영업기간에 관계없이 계속 누적됩니다.</p><div class="form-grid">${inventoryImportFields.map(([key,label])=>`<div class="field"><label>${label}</label><select class="inv-map" data-key="${key}"><option value="">연결 안 함</option>${x.headers.map(h=>`<option value="${esc(h)}" ${guessInventoryHeader(key,x.headers)===h?'selected':''}>${esc(h)}</option>`).join('')}</select></div>`).join('')}<div class="field"><label>공통 입·출고일 (날짜 없는 행에만 적용)</label><input type="date" id="invImportDate"></div></div><div class="import-preview table-wrap" style="margin-top:12px"><table class="table"><thead><tr>${x.headers.map(h=>`<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${x.rows.slice(0,8).map(r=>`<tr>${x.headers.map(h=>`<td>${esc(formatCell(r[h]))}</td>`).join('')}</tr>`).join('')}</tbody></table></div><div class="actions" style="margin-top:12px"><button class="primary" id="invImportPreview">재고 반영 확인</button><button data-action="cancelImport">취소</button></div></div>`;
 $('#invImportPreview').onclick=()=>{const mapping=Object.fromEntries($$('.inv-map').map(s=>[s.dataset.key,s.value]));try{const plan=planInventoryImport(state,x.rows,mapping,$('#invImportDate').value);reviewInventoryImport(x,plan);}catch(e){alert(e.message);}};
}
function inventoryImportDate(value){
 if(value instanceof Date&&!isNaN(value))value=formatCell(value);
 const m=String(value??'').trim().match(/^(20\d{2})[-./]?(\d{1,2})[-./]?(\d{1,2})$/);
 if(!m)return '';
 const d=m[1]+'-'+pad(m[2])+'-'+pad(m[3]);
 return !isNaN(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d?d:'';
}
function inventoryImportQty(value){
 const raw=String(value??'').trim();
 if(!raw)return 0;
 if(!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,3})?$/.test(raw))return NaN;
 const n=Number(raw.replace(/,/g,''));
 return Number.isSafeInteger(Math.round(n*1000))&&n>=0?n:NaN;
}
function planInventoryImport(base,rows,mapping,defaultDate){
 if(!mapping.name&&!mapping.code)throw new Error('품목명 또는 품목코드를 연결하세요.');
 const wide=!!(mapping.incoming||mapping.outgoing),vertical=!!(mapping.direction&&mapping.quantity);
 if(wide&&vertical)throw new Error('입고·출고수량 열 또는 구분·수량 열 중 한 방식만 연결하세요.');
 if(!wide&&!vertical)throw new Error('입고수량/출고수량 또는 구분과 수량을 연결하세요.');
 if(new Set(Object.values(mapping).filter(Boolean)).size!==Object.values(mapping).filter(Boolean).length)throw new Error('같은 엑셀 열을 두 항목에 연결하지 마세요.');
 const draft=structuredClone(base);draft.inventoryItems||=[];draft.inventoryMoves||=[];
 const originalItems=new Set(draft.inventoryItems.map(i=>i.id)),originalMoves=draft.inventoryMoves.slice(),review=[],moves=[],groups=new Map(),newIds=new Set();
 const codeKey=v=>String(v??'').trim().toLowerCase(),nameKey=v=>String(v??'').trim().replace(/\s+/g,' ').toLowerCase(),qtySum=(a,b)=>Math.round((a+b)*1000)/1000;
 const fail=(i,msg)=>{throw new Error((i+2)+'행: '+msg);};
 for(let i=0;i<rows.length;i++){
  const r=rows[i],v=k=>mapping[k]?r[mapping[k]]:'';
  let incoming=0,outgoing=0;
  if(wide){incoming=inventoryImportQty(v('incoming'));outgoing=inventoryImportQty(v('outgoing'));}else{
   const q=inventoryImportQty(v('quantity')),dir=String(v('direction')??'').trim().toLowerCase();
   if(!Number.isFinite(q))fail(i,'수량은 0 이상의 숫자(소수 셋째 자리까지)여야 합니다.');
   if(q===0)continue;
   if(['입고','in','입'].includes(dir))incoming=q;else if(['출고','out','출'].includes(dir))outgoing=q;else fail(i,'구분은 입고 또는 출고로 입력하세요.');
  }
  if(!Number.isFinite(incoming)||!Number.isFinite(outgoing))fail(i,'입고·출고수량을 확인하세요. 음수나 문자는 입력할 수 없습니다.');
  if(!incoming&&!outgoing)continue;
  const name=String(v('name')??'').trim(),code=String(v('code')??'').trim(),unit=String(v('unit')??'').trim(),memo=String(v('memo')??'').trim();
  const date=inventoryImportDate(String(v('date')??'').trim()?v('date'):defaultDate);
  if(!date)fail(i,'입·출고일이 없거나 올바르지 않습니다. 공통 날짜 또는 엑셀 날짜를 확인하세요.');
  if(!name&&!code)fail(i,'품목명 또는 품목코드가 필요합니다.');
  let hits=code?draft.inventoryItems.filter(it=>codeKey(it.code)===codeKey(code)):draft.inventoryItems.filter(it=>nameKey(it.name)===nameKey(name));
  if(hits.length>1)fail(i,'같은 코드 또는 품목명이 여러 개입니다. 품목코드로 구분하세요.');
  let item=hits[0];
  if(item&&name&&nameKey(item.name)!==nameKey(name))fail(i,'품목코드와 품목명이 일치하지 않습니다.');
  if(!item&&code&&name){
   const same=draft.inventoryItems.filter(it=>nameKey(it.name)===nameKey(name));
   if(same.length)fail(i,'같은 품목명이 다른 코드 또는 코드 없이 등록되어 있습니다. 재고탭에서 코드 확인 후 다시 시도하세요.');
  }
  if(!item){
   if(!name)fail(i,'신규 품목은 품목명이 필요합니다.');
   item={id:uid('inv'),name,code,unit:unit||'개',memo:''};draft.inventoryItems.push(item);newIds.add(item.id);
  }
  if(unit&&unit!==String(item.unit||'개'))fail(i,'등록된 품목 단위('+item.unit+')와 엑셀 단위가 다릅니다.');
  let group=groups.get(item.id);
  if(!group){
   const before=originalMoves.filter(m=>m.itemId===item.id).reduce((a,m)=>qtySum(a,(m.type==='in'?1:-1)*Number(m.qty)),0);
   group={item,before,incoming:0,outgoing:0,after:before,isNew:!originalItems.has(item.id)};groups.set(item.id,group);
  }
  group.incoming=qtySum(group.incoming,incoming);group.outgoing=qtySum(group.outgoing,outgoing);group.after=qtySum(qtySum(group.before,group.incoming),-group.outgoing);
  if(!Number.isSafeInteger(Math.round(group.after*1000)))fail(i,'재고 수량 범위를 초과했습니다.');
  const duplicate=[];
  for(const [type,qty] of [['in',incoming],['out',outgoing]])if(qty>0){
   const m={id:uid('move'),itemId:item.id,date,type,qty,memo,source:'inventoryImport'};
   if([...originalMoves,...moves].some(o=>o.itemId===m.itemId&&o.date===date&&o.type===type&&Number(o.qty)===qty))duplicate.push(type==='in'?'입고':'출고');
   moves.push(m);
  }
  review.push({row:i+2,item,date,incoming,outgoing,memo,duplicate});
 }
 if(!moves.length)throw new Error('반영할 입고·출고수량이 없습니다.');
 return {draft,review,moves,groups:[...groups.values()],newCount:newIds.size,duplicateCount:review.filter(r=>r.duplicate.length).length};
}
function reviewInventoryImport(x,plan){
 const base=state,negative=plan.groups.filter(g=>g.after<0),fmt=inventoryNumber,acceptNeeded=plan.duplicateCount>0||negative.length>0;
 openModal('재고 반영 확인',`<div class="summary-line"><span>품목 <strong>${plan.groups.length}개</strong></span><span>신규 품목 <strong>${plan.newCount}개</strong></span><span>입·출고 기록 <strong>${plan.moves.length}건</strong></span></div>
 <p class="muted">신규 품목은 최종 반영할 때만 등록됩니다. 기존 재고에 수량이 가감됩니다.</p><div class="table-wrap"><table class="table"><thead><tr><th>품목</th><th>현재 재고</th><th>입고</th><th>출고</th><th>반영 후 재고</th></tr></thead><tbody>${plan.groups.map(g=>`<tr><td>${esc(g.item.name)} <span class="muted">${esc(g.item.code)}${g.isNew?' · 신규':''}</span><div class="muted">${esc(g.item.unit)}</div></td><td>${fmt(g.before)}</td><td>${fmt(g.incoming)}</td><td>${fmt(g.outgoing)}</td><td class="${g.after<0?'negative':''}"><strong>${fmt(g.after)}</strong></td></tr>`).join('')}</tbody></table></div>
 <h3 style="margin:16px 0 8px">입·출고 상세</h3><div class="table-wrap"><table class="table"><thead><tr><th>날짜</th><th>품목</th><th>입고</th><th>출고</th><th>메모</th></tr></thead><tbody>${plan.review.map(r=>`<tr><td>${dateLabel(r.date)}</td><td>${esc(r.item.name)} <span class="muted">${esc(r.item.code)}</span>${r.duplicate.length?'<div class="negative">중복 의심: '+r.duplicate.join(', ')+'</div>':''}</td><td>${fmt(r.incoming)}</td><td>${fmt(r.outgoing)}</td><td>${esc(r.memo)}</td></tr>`).join('')}</tbody></table></div>
 ${acceptNeeded?`<label class="danger-box" style="display:flex;gap:8px;margin-top:12px;align-items:flex-start"><input type="checkbox" id="invImportAccept"><span>${plan.duplicateCount?'중복 의심 '+plan.duplicateCount+'행. 같은 날짜·품목·구분·수량이 이미 있거나 파일 내 중복됩니다. ':''}${negative.length?'반영 후 마이너스 재고 '+negative.length+'품목. ':''}확인했고 그대로 반영합니다.</span></label>`:''}`,{wide:true,saveText:'최종 반영',onSave:()=>{
  if(acceptNeeded&&!$('#invImportAccept').checked)return alert('중복 또는 마이너스 재고 경고를 확인하세요.');
  if(state!==base)return alert('최신 자료가 변경됐습니다. 다시 업로드하세요.');
  plan.draft.inventoryMoves.push(...plan.moves);
  plan.draft.imports.push({id:uid('imp'),typeLabel:'재고 입·출고',fileName:x.file.name,periodId:'',result:'품목 '+plan.groups.length+'개 · 입고 '+plan.moves.filter(m=>m.type==='in').length+'건 · 출고 '+plan.moves.filter(m=>m.type==='out').length+'건',createdAt:new Date().toISOString()});
  state=plan.draft;importContext=null;closeModal();saveState();renderAll();
 }});
}
async function downloadInventoryTemplate(){
 if(!await ensureXlsx()||typeof XLSX==='undefined')return toast('엑셀 모듈을 불러오지 못했습니다.');
 const ws=XLSX.utils.aoa_to_sheet([['날짜','품목코드','품목명','단위','입고수량','출고수량','메모']]);
 ws['!cols']=[{wch:15},{wch:14},{wch:22},{wch:8},{wch:12},{wch:12},{wch:24}];
 const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,ws,'재고입출고');XLSX.writeFile(wb,'재고_입출고_업로드양식.xlsx');
}

async function downloadXlsx(filename,sheets){
 const valid=sheets.filter(s=>Array.isArray(s.rows)&&s.rows.length);
 if(!valid.length)return toast('다운로드할 내역이 없습니다.');
 if(!await ensureXlsx()||typeof XLSX==='undefined')return toast('엑셀 모듈을 불러오지 못했습니다. 인터넷 연결을 확인해 주세요.');
 try{
  const wb=XLSX.utils.book_new();
  valid.forEach((s,i)=>{
   const ws=XLSX.utils.aoa_to_sheet([s.headers,...s.rows]);
   ws['!cols']=s.headers.map((h,j)=>({wch:Math.min(48,Math.max(12,String(h).length*2+2,...s.rows.slice(0,300).map(row=>String(row[j]??'').length+2)))}));
   ws['!autofilter']={ref:ws['!ref']};
   XLSX.utils.book_append_sheet(wb,ws,String(s.name||'자료'+(i+1)).replace(/[\\/:?*\[\]]/g,'_').slice(0,31));
  });
  XLSX.writeFile(wb,filename.replace(/[\\/:?*"<>|]/g,'_')+'_'+today()+'.xlsx');
 }catch(e){alert('엑셀 다운로드 실패: '+e.message);}
}
function addExcelButton(viewId,callback){
 const head=$('#'+viewId+' .section-head');if(!head)return;
 let actions=head.querySelector(':scope > .actions');
 if(!actions){actions=document.createElement('div');actions.className='actions';for(const button of [...head.children].filter(el=>el.tagName==='BUTTON'))actions.append(button);head.append(actions);}
 const b=document.createElement('button');b.className='small';b.type='button';b.textContent='엑셀 다운로드';b.onclick=callback;actions.prepend(b);
}
function statsExportSheet(table,name){
 const headers=[...table.querySelectorAll('thead th')].map(th=>th.textContent.trim());
 const rows=[...table.querySelectorAll('tbody tr')].filter(tr=>!tr.querySelector('td.empty')&&tr.cells.length===headers.length).map(tr=>[...tr.cells].map((cell,i)=>{
  const text=cell.textContent.trim();
  if(i>0&&/^-?[\d,]+\s*(?:원|건)?$/.test(text))return Number(text.replace(/[원건,\s]/g,''));
  return text;
 }));
 return {name,headers,rows};
}
function exportInventoryView(){
 const items=state.inventoryItems.filter(i=>norm(i.name+' '+i.code).includes(norm(inventoryQuery))).sort((a,b)=>a.name.localeCompare(b.name,'ko'));
 const details=items.flatMap(i=>{
  let balance=0;return state.inventoryMoves.filter(m=>m.itemId===i.id).sort((a,b)=>a.date.localeCompare(b.date)).map(m=>{
   balance=inventoryRound(balance+(m.type==='in'?Number(m.qty):-Number(m.qty)));
   return [m.date,String(i.code||''),i.name,i.unit||'개',m.type==='in'?Number(m.qty):0,m.type==='out'?Number(m.qty):0,balance,m.memo||''];
  });
 }).filter(r=>inventoryViewMode!=='date'||((!inventoryFrom||r[0]>=inventoryFrom)&&(!inventoryTo||r[0]<=inventoryTo))).sort((a,b)=>b[0].localeCompare(a[0])||a[2].localeCompare(b[2],'ko'));
 let summary;
 if(inventoryViewMode==='date'){
  const itemMap=new Map(items.map(i=>[i.id,i]));
  summary={name:'날짜별 재고',headers:['날짜','품목코드','품목명','단위','입고수량','출고수량','일자 종료 재고'],rows:inventoryDateRows(items,state.inventoryMoves,inventoryFrom,inventoryTo).map(r=>{const i=itemMap.get(r.itemId);return [r.date,String(i.code||''),i.name,i.unit||'개',r.incoming,r.outgoing,r.balance];})};
 }else{
  summary={name:'통합 재고',headers:['품목코드','품목명','단위','누적 입고','누적 출고','현재 재고'],rows:items.map(i=>{const moves=state.inventoryMoves.filter(m=>m.itemId===i.id);return [String(i.code||''),i.name,i.unit||'개',inventoryRound(moves.filter(m=>m.type==='in').reduce((a,m)=>a+Number(m.qty),0)),inventoryRound(moves.filter(m=>m.type==='out').reduce((a,m)=>a+Number(m.qty),0)),inventoryBalance(i.id)];})};
 }
 return downloadXlsx(inventoryViewMode==='date'?'재고_날짜별':'재고_통합',[summary,{name:'입출고 상세',headers:['날짜','품목코드','품목명','단위','입고수량','출고수량','누적 재고','메모'],rows:details}]);
}
function formatCustomerPhone(value){
 const original=String(value??'').trim(),d=original.replace(/\D/g,'');
 if(original.startsWith('+')||d.length>11)return original;
 if(!d)return '';
 if(d.startsWith('02')){
  if(d.length<=2)return d;
  if(d.length<=6)return d.slice(0,2)+'-'+d.slice(2);
  const middle=d.length===10?4:3;return d.slice(0,2)+'-'+d.slice(2,2+middle)+(d.length>2+middle?'-'+d.slice(2+middle):'');
 }
 if(d.startsWith('0')){
  if(d.length<=3)return d;
  const middle=d.startsWith('010')||d.length===11?4:3;
  return d.slice(0,3)+'-'+d.slice(3,3+middle)+(d.length>3+middle?'-'+d.slice(3+middle):'');
 }
 if(d.length===8)return d.slice(0,4)+'-'+d.slice(4);
 return d;
}
const moneyInputSelector='#fSaleAmount,#fSaleUnit,#fPayAmount,#fPlanAmount,#fReturnAmount,#fCompleteAmount,#fProductPrice,#eProductPrice,.alloc-amount,[data-review-amount],[data-money]';
function formatAmountInput(value){
 const raw=String(value??'').replace(/[,\s]/g,'');
 if(!raw)return '';
 if(!/^\d+$/.test(raw))return String(value??'');
 return raw.replace(/^0+(?=\d)/,'').replace(/\B(?=(\d{3})+(?!\d))/g,',');
}
document.addEventListener('input',e=>{
 const el=e.target;if(!el.matches?.(moneyInputSelector))return;
 const before=el.value,pos=el.selectionStart??before.length,amount=formatAmountInput(before);
 if(amount===before)return;
 const digitsBefore=before.slice(0,pos).replace(/\D/g,'').length;
 el.value=amount;let place=0,seen=0;
 while(place<amount.length&&seen<digitsBefore){if(/\d/.test(amount[place]))seen++;place++;}
 if(pos===before.length)place=amount.length;
 try{el.setSelectionRange(place,place);}catch{}
},true);
function bindCustomerPhoneInputs(){
 for(const input of $$('#fCustomerPhone,#eCustomerPhone')){
  input.type='tel';input.autocomplete='tel';input.inputMode='tel';input.value=formatCustomerPhone(input.value);
  input.addEventListener('input',()=>{
   const old=input.value,pos=input.selectionStart??old.length,digitsBefore=old.slice(0,pos).replace(/\D/g,'').length;
   const formatted=formatCustomerPhone(old);if(formatted===old)return;
   input.value=formatted;
   let place=0,seen=0;while(place<formatted.length&&seen<digitsBefore){if(/\d/.test(formatted[place]))seen++;place++;}
   if(pos===old.length)place=formatted.length;
   try{input.setSelectionRange(place,place);}catch{}
  });
 }
}

function importFields(type){return {
  sale:[['date','판매일'],['customerName','고객명'],['customerCode','고객코드'],['productName','판매상품'],['amount','판매금액']],
  payment:[['date','입금일'],['customerName','고객명'],['customerCode','고객코드'],['amount','수금액']],
  return:[['date','반품일'],['customerName','고객명'],['customerCode','고객코드'],['productName','반품상품'],['amount','반품금액']],
  customer:[['customerName','고객명'],['customerCode','고객코드'],['phone','전화번호']],
  product:[['productName','상품명'],['productCode','상품코드']],
  summary:[['customerName','고객명'],['customerCode','고객코드'],['phone','전화번호'],['sales','실매출'],['returns','반품액'],['payments','입금액'],['balance','미입금액']]
}[type]||[];}
function guessHeader(field,headers){const syn={date:['일자','날짜','판매일','입금일','반품일','거래일'],customerName:['고객명','회원명','성명','이름'],customerCode:['고객코드','회원코드','코드'],phone:['전화','연락처','전화번호'],productName:['상품','품목','제품','품명','판매상품','반품상품'],productCode:['상품코드','품목코드','제품코드'],amount:['금액','판매금액','실매출','입금액','수금액','반품액'],sales:['실매출','판매총액'],returns:['반품액','반품총액'],payments:['입금액','수금액'],balance:['미입금액','미수금','잔액']}[field]||[];return headers.find(h=>syn.some(s=>norm(h).includes(norm(s))))||'';}
function renderImportWorkspace(){
  const x=importContext;if(!x)return;if(x.type==='inventory')return renderInventoryImportWorkspace(x);const fields=importFields(x.type);
  $('#importWorkspace').innerHTML=`<div class="card"><h3>열 연결 및 미리보기</h3><div class="form-grid" style="margin-top:12px">${fields.map(([key,label])=>`<div class="field"><label>${label}</label><select class="map-select" data-key="${key}"><option value="">연결 안 함</option>${x.headers.map(h=>`<option value="${esc(h)}" ${guessHeader(key,x.headers)===h?'selected':''}>${esc(h)}</option>`).join('')}</select></div>`).join('')}</div><div class="import-preview table-wrap" style="margin-top:12px"><table class="table"><thead><tr>${x.headers.map(h=>`<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${x.rows.slice(0,8).map(r=>`<tr>${x.headers.map(h=>`<td>${esc(formatCell(r[h]))}</td>`).join('')}</tr>`).join('')}</tbody></table></div><div class="actions" style="margin-top:12px"><button class="primary" data-action="applyImport">${x.rows.length}행 반영</button><button data-action="cancelImport">취소</button></div></div>`;
}
function formatCell(v){if(v instanceof Date)return `${v.getFullYear()}-${pad(v.getMonth()+1)}-${pad(v.getDate())}`;return String(v??'');}
function normalizeDate(v){if(v instanceof Date)return `${v.getFullYear()}-${pad(v.getMonth()+1)}-${pad(v.getDate())}`;const s=String(v||'').trim();if(!s)return today();const m=s.match(/(20\d{2})\D?(\d{1,2})\D?(\d{1,2})/);if(m)return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;const m2=s.match(/(\d{1,2})\D+(\d{1,2})/);if(m2)return `${new Date().getFullYear()}-${pad(m2[1])}-${pad(m2[2])}`;return today();}
function findOrCreateCustomer(name,code,phone,periodId){let c=code?state.customers.find(x=>String(x.code)===String(code).trim()):null;if(!c){const same=state.customers.filter(x=>norm(x.name)===norm(name));if(same.length===1)c=same[0];else if(same.length>1)return {error:'동명이인 확인 필요'};}if(!c){if(!name)return {error:'고객명 없음'};c={id:uid('cus'),name:String(name).trim(),code:String(code||'').trim(),phone:formatCustomerPhone(phone),address:'',memo:'',status:'active',registrationDate:today(),registrationPeriodId:periodId,createdAt:today()};state.customers.push(c);}if(!state.periodCustomers.some(x=>x.periodId===periodId&&x.customerId===c.id))state.periodCustomers.push({periodId,customerId:c.id,active:true});return {customer:c};}
function findOrCreateProduct(name,code){let p=code?state.products.find(x=>String(x.code)===String(code).trim()):null;if(!p&&name)p=state.products.find(x=>norm(x.name)===norm(name));if(!p){if(!name)return null;p={id:uid('prod'),name:String(name).trim(),code:String(code||'').trim(),price:0,memo:'',active:true};state.products.push(p);}return p;}
function applyImport(){
  const x=importContext;if(!x)return;const mapping={};$$('.map-select').forEach(s=>mapping[s.dataset.key]=s.value);if(x.type==='payment')return stagePaymentImport(x,mapping);let ok=0,skip=0;const errors=[];
  for(let i=0;i<x.rows.length;i++){
    const r=x.rows[i],v=k=>mapping[k]?r[mapping[k]]:'';
    if(x.type==='customer'){const f=findOrCreateCustomer(v('customerName'),v('customerCode'),v('phone'),x.periodId);if(f.error){skip++;errors.push(`${i+2}행 ${f.error}`);}else ok++;continue;}
    if(x.type==='product'){const p=findOrCreateProduct(v('productName'),v('productCode'));p?ok++:skip++;continue;}
    if(x.type==='summary'){const f=findOrCreateCustomer(v('customerName'),v('customerCode'),v('phone'),x.periodId);if(f.error){skip++;errors.push(`${i+2}행 ${f.error}`);}else ok++;continue;}
    const f=findOrCreateCustomer(v('customerName'),v('customerCode'),'',x.periodId);if(f.error){skip++;errors.push(`${i+2}행 ${f.error}`);continue;}const c=f.customer;
    if(x.type==='sale'){const p=findOrCreateProduct(v('productName'),'');const amount=num(v('amount'));if(!p||amount<=0){skip++;continue;}state.sales.push({id:uid('sale'),periodId:x.periodId,customerId:c.id,date:normalizeDate(v('date')),productId:p.id,productName:p.name,qty:1,unitPrice:amount,amount,source:'import',createdAt:today()});ok++;}

    if(x.type==='return'){const amount=num(v('amount')),pname=String(v('productName')||'').trim();const sale=customerSales(c.id,x.periodId).filter(s=>saleOutstanding(s)>0&&(!pname||norm(s.productName)===norm(pname))).sort((a,b)=>a.date.localeCompare(b.date))[0];if(!sale||amount<=0){skip++;continue;}state.returns.push({id:uid('ret'),saleId:sale.id,periodId:x.periodId,customerId:c.id,registerDate:normalizeDate(v('date')),dueDate:normalizeDate(v('date')),originalDueDate:normalizeDate(v('date')),completionDate:normalizeDate(v('date')),amount:Math.min(amount,num(sale.amount)-completedReturnsForSale(sale.id)),returnType:amount>=sale.amount?'full':'partial',status:'completed',productName:sale.productName,source:'import',memo:'업로드 반품'});ok++;}
  }
  state.imports.push({id:uid('imp'),typeLabel:{sale:'판매',payment:'수금',return:'반품',customer:'고객명단',product:'상품목록',summary:'집계표'}[x.type],fileName:x.file.name,periodId:x.periodId,result:`성공 ${ok}건 · 건너뜀 ${skip}건${errors.length?' · '+errors.slice(0,2).join(', '):''}`,createdAt:new Date().toISOString()});saveState();importContext=null;renderAll();toast(`업로드 완료: ${ok}건 반영, ${skip}건 건너뜀`);
}

function exportBackup(){const blob=new Blob([JSON.stringify(state,null,2)],{type:'application/json'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=`고객판매수금_백업_${today()}.json`;a.click();URL.revokeObjectURL(a.href);}
function importBackup(file){const rd=new FileReader();rd.onload=()=>{try{const x=JSON.parse(rd.result);if(!x.version)throw new Error();if(!confirm('현재 데이터를 백업파일로 덮어쓸까요?'))return;state=checkData(x);saveState();renderAll();toast('백업을 불러왔습니다.');}catch(e){toast('올바른 백업파일이 아닙니다.');}};rd.readAsText(file);}
function clearSample(){if(!confirm('고객·상품은 남기고 모든 판매·수금·반품·예정·메모·업로드 기록을 비울까요?'))return;state.sales=[];state.payments=[];state.returns=[];state.paymentPlans=[];state.notes=[];state.imports=[];saveState();renderAll();toast('거래자료를 비웠습니다.');}


/* =========================
   3차 사용성·관리 기능 보강
   ========================= */
const ui3 = {
  customer: { query:'', selectedId:'', days:'', daysMode:'gte', sort:'oldest', status:'all' },
  product: { query:'', selectedId:'', status:'all' },
  note: { customerId:'', customerQuery:'', type:'', from:'', to:'', query:'' },
  stats: {
    from:'', to:'',
    groups:new Set(['product']),
    productIds:new Set(), customerIds:new Set(),
    noteTypes:new Set(['수금','판매','반품','기타']), transactionTypes:new Set(['sale','payment','return'])
  }
};
let customerDetailContext = { customerId:'', types:new Set(['sale','payment','return']) };

function ensureV3State(){
  state.customers.forEach(c=>{
    if(c.status==='inactive') c.status='dormant';
    if(!['active','dormant','deleted'].includes(c.status)) c.status='active';
    if(!Array.isArray(c.statusHistory)) c.statusHistory=[];
    c.address=c.address||''; c.memo=c.memo||'';
  });
  state.products.forEach(p=>{
    if(!Array.isArray(p.statusHistory)) p.statusHistory=[];
    if(!p.status) p.status=p.active===false?'stopped':'active';
    if(!['active','stopped','deleted'].includes(p.status)) p.status='active';
    p.active=p.status==='active';
  });
  state.notes.forEach(n=>{ if(!n.statusHistory) n.statusHistory=[]; });
  state.version=3;
}

function currentPeriodCustomers(includeDeleted=false){
  const pid=activePeriodId();
  const ids=new Set(state.periodCustomers.filter(x=>x.periodId===pid&&x.active).map(x=>x.customerId));
  return state.customers.filter(c=>ids.has(c.id)&&(includeDeleted||c.status!=='deleted'));
}

function customerStatusLabel(status){ return ({active:'거래중',dormant:'휴면',deleted:'삭제'})[status]||status; }
function productStatusLabel(status){ return ({active:'판매중',stopped:'판매중지',deleted:'삭제'})[status]||status; }
function latestHistory(history=[]){ return history.slice().sort((a,b)=>(b.date||'').localeCompare(a.date||''))[0]||null; }

function renderAll(){
  ensureV3State();
  renderPeriodSelect();
  renderTopAlerts();
  renderDashboard();
  renderCustomers();
  renderProducts();
  renderInventory();
  renderNotes();
  renderStats();
  renderImports();
  renderSettings();
  showView(currentView,false);
}

function completedTodayItems(){
  const pid=activePeriodId(), t=today();
  const plans=state.paymentPlans.filter(x=>x.periodId===pid&&x.status==='completed'&&x.completionDate===t).map(x=>({...x,kind:'paymentPlan'}));
  const returns=state.returns.filter(x=>x.periodId===pid&&x.status==='completed'&&x.completionDate===t).map(x=>({...x,kind:'returnPlan'}));
  const notes=state.notes.filter(x=>x.periodId===pid&&x.done&&x.completionDate===t).map(x=>({...x,kind:'notePlan'}));
  return [...plans,...returns,...notes].sort((a,b)=>(a.completionDate||'').localeCompare(b.completionDate||''));
}

function renderTopAlerts(){
  const items=dueItems();
  const todayCount=items.filter(x=>x.dueDate===today()).length;
  const late=items.filter(x=>x.dueDate<today()).length;
  const completed=completedTodayItems().length;
  $('#topAlerts').innerHTML=`<div class="alert-strip">
    <button class="alert-chip ${todayCount?'due':''}" data-action="showDue">오늘 예정 ${todayCount}건</button>
    <button class="alert-chip ${late?'late':''}" data-action="showDue">지연 알림 ${late}건</button>
    <button class="alert-chip completed-chip" data-action="showCompletedToday">오늘 완료 ${completed}건</button>
    <span class="alert-note">예정 건은 실제 완료 전 금액에 반영되지 않습니다.</span>
  </div>`;
}

function renderCompletedItem(x){
  const c=customer(x.customerId);
  const title=x.kind==='paymentPlan'?'수금완료':x.kind==='returnPlan'?'반품완료':`${x.type||'기타'} 메모완료`;
  const amount=x.kind==='notePlan'?'':` · ${money(x.amount)}`;
  const original=x.originalDueDate&&x.originalDueDate!==x.completionDate?` · 기존 예정 ${dateLabel(x.originalDueDate)}`:'';
  return `<div class="list-item"><div class="main"><div class="title">${title} · ${esc(c?.name||'-')}${amount}</div><div class="sub">완료 ${dateLabel(x.completionDate)}${original}${x.memo||x.content?` · ${esc(x.memo||x.content)}`:''}</div></div><span class="badge completed">완료</span></div>`;
}
function showCompletedTodayModal(){
  const items=completedTodayItems();
  openModal('오늘 완료내역',items.length?`<div class="list">${items.map(renderCompletedItem).join('')}</div>`:'<div class="empty">오늘 완료 처리한 내역이 없습니다.</div>',{wide:true});
}

function periodCardsHtml(){
  return state.periods.slice().sort((a,b)=>b.startDate.localeCompare(a.startDate)).map(p=>{
    const count=state.periodCustomers.filter(x=>x.periodId===p.id&&x.active).length;
    const sales=state.sales.filter(x=>x.periodId===p.id).reduce((a,x)=>a+num(x.amount),0);
    const rets=state.returns.filter(x=>x.periodId===p.id&&x.status==='completed').reduce((a,x)=>a+num(x.amount),0);
    const pays=state.payments.filter(x=>x.periodId===p.id).reduce((a,x)=>a+num(x.amount),0);
    const bal=state.periodCustomers.filter(x=>x.periodId===p.id&&x.active).reduce((a,x)=>a+customerBalance(x.customerId,p.id),0);
    return `<div class="card period-card"><div class="section-head no-margin"><div><h3>${esc(p.name)}</h3><div class="muted">${dateLabel(p.startDate)} ~ ${p.endDate?dateLabel(p.endDate):'진행중'} · 고객 ${count}명</div></div><span class="badge ${p.status==='active'?'completed':'cancelled'}">${p.status==='active'?'진행중':'종료'}</span></div><div class="period-kpis"><span>판매 <strong>${money(sales)}</strong></span><span>반품 <strong>${money(rets)}</strong></span><span>수금 <strong>${money(pays)}</strong></span><span>잔액 <strong class="${bal<0?'negative':''}">${money(bal)}</strong></span></div><div class="actions period-actions"><button data-action="selectPeriod" data-id="${p.id}">이 기간 보기</button><button data-action="editPeriod" data-id="${p.id}">수정</button>${p.status==='active'?`<button data-action="closePeriod" data-id="${p.id}">기간 종료</button>`:''}</div></div>`;
  }).join('');
}

function renderDashboard(){
  const pid=activePeriodId();
  const sales=state.sales.filter(x=>x.periodId===pid).reduce((a,x)=>a+num(x.amount),0);
  const returns=state.returns.filter(x=>x.periodId===pid&&x.status==='completed').reduce((a,x)=>a+num(x.amount),0);
  const payments=state.payments.filter(x=>x.periodId===pid).reduce((a,x)=>a+num(x.amount),0);
  const balance=currentPeriodCustomers().reduce((a,c)=>a+customerBalance(c.id,pid),0);
  $('#dashboardView').innerHTML=`
    <div class="grid cards">${metric('판매총액',sales)}${metric('반품완료',returns)}${metric('수금총액',payments)}${metric('현재 잔액',balance,true)}</div>
    <div class="section-head"><div><h2>영업기간 관리</h2><div class="muted">새 영업기간을 시작할 때 기존 고객을 골라 유지할 수 있습니다.</div></div><button class="primary" data-action="addPeriod">＋ 새 영업기간</button></div>
    <div class="grid period-grid">${periodCardsHtml()}</div>`;
 addExcelButton('dashboardView',()=>downloadXlsx('영업기간_현황',[{name:'영업기간',headers:['기간명','시작일','종료일','고객수','판매','반품','수금','잔액'],rows:state.periods.map(p=>{const sa=state.sales.filter(x=>x.periodId===p.id).reduce((a,x)=>a+num(x.amount),0),re=state.returns.filter(x=>x.periodId===p.id&&x.status==='completed').reduce((a,x)=>a+num(x.amount),0),pa=state.payments.filter(x=>x.periodId===p.id).reduce((a,x)=>a+num(x.amount),0);return [p.name,p.startDate,p.endDate||'',state.periodCustomers.filter(x=>x.periodId===p.id&&x.active).length,sa,re,pa,sa-re-pa];})}]));
}

function captureCustomerFilters(){
  if(!$('#customerFilterSearch')) return;
  ui3.customer.query=$('#customerFilterSearch').value.trim();
  ui3.customer.selectedId=$('#customerFilter').value||'';
  ui3.customer.days=$('#daysFilter3').value||'';
  ui3.customer.daysMode=$('#daysMode3').value||'gte';
  ui3.customer.sort=$('#customerSort3').value||'oldest';
  ui3.customer.status=$('#customerStatusFilter3').value||'all';
}

function renderCustomers(){
  captureCustomerFilters();
  const pid=activePeriodId();
  const ids=new Set(state.periodCustomers.filter(x=>x.periodId===pid&&x.active).map(x=>x.customerId));
  let base=state.customers.filter(c=>ids.has(c.id));
  if(ui3.customer.status!=='all') base=base.filter(c=>c.status===ui3.customer.status);
  else base=base.filter(c=>c.status!=='deleted');
  let list=base.map(c=>customerSummary(c,pid));
  const q=norm(ui3.customer.query);
  if(ui3.customer.selectedId) list=list.filter(x=>x.customer.id===ui3.customer.selectedId);
  else if(q) list=list.filter(x=>norm(`${x.customer.name}${x.customer.code}${x.customer.phone}${x.customer.address}`).includes(q));
  if(ui3.customer.days!==''){
    const d=num(ui3.customer.days);
    list=list.filter(x=>x.oldest&&(ui3.customer.daysMode==='eq'?x.days===d:x.days>=d));
  }
  list.sort((a,b)=>{
    if(ui3.customer.sort==='balance') return b.balance-a.balance;
    if(ui3.customer.sort==='name') return a.customer.name.localeCompare(b.customer.name,'ko');
    if(!a.oldest&&b.oldest)return 1;if(a.oldest&&!b.oldest)return -1;if(!a.oldest&&!b.oldest)return b.balance-a.balance;
    return a.oldest.date.localeCompare(b.oldest.date);
  });
  $('#customersView').innerHTML=`
    <div class="section-head"><div><h2>고객</h2><div class="muted">${esc(periodName(pid))} 고객 ${base.length}명</div></div><button class="primary" data-action="addCustomer">＋ 고객 등록</button></div>
    <div class="card toolbar customer-toolbar">
      ${customerSearchField('customerFilter',ui3.customer.selectedId,'고객 검색')}
      <div class="field"><label>미수 경과일</label><input id="daysFilter3" type="number" min="0" value="${esc(ui3.customer.days)}" placeholder="예: 30"></div>
      <div class="field"><label>경과일 방식</label><select id="daysMode3"><option value="gte" ${ui3.customer.daysMode==='gte'?'selected':''}>입력일 이상</option><option value="eq" ${ui3.customer.daysMode==='eq'?'selected':''}>정확히 입력일</option></select></div>
      <div class="field"><label>고객상태</label><select id="customerStatusFilter3"><option value="all" ${ui3.customer.status==='all'?'selected':''}>삭제 제외 전체</option><option value="active" ${ui3.customer.status==='active'?'selected':''}>거래중</option><option value="dormant" ${ui3.customer.status==='dormant'?'selected':''}>휴면</option><option value="deleted" ${ui3.customer.status==='deleted'?'selected':''}>삭제</option></select></div>
      <div class="field"><label>정렬</label><select id="customerSort3"><option value="oldest" ${ui3.customer.sort==='oldest'?'selected':''}>오래된 미수 순</option><option value="balance" ${ui3.customer.sort==='balance'?'selected':''}>잔액 큰 순</option><option value="name" ${ui3.customer.sort==='name'?'selected':''}>이름 순</option></select></div>
      <button data-action="applyCustomerFilter" class="primary">조회</button><button data-action="resetCustomerFilter">초기화</button>
    </div>
    <div class="table-wrap customer-table-wrap"><table class="table customer-table"><thead><tr><th>고객명/상태</th><th>코드/전화</th><th class="align-right">잔액</th><th>미수 시작 판매건</th><th>최근 판매건</th><th>미수기간 판매</th><th>최근 수금</th><th>경과일</th><th>관리</th></tr></thead><tbody>
    ${list.length?list.map(x=>{const c=x.customer;const hist=latestHistory(c.statusHistory);return `<tr><td><button class="customer-link" data-action="customerDetail" data-id="${c.id}">${esc(c.name)}</button><div class="muted">${customerStatusLabel(c.status)}${hist?` · ${dateLabel(hist.date)}`:''}</div></td><td>${esc(c.code||'-')}<div class="muted">${esc(c.phone||'-')}</div></td><td class="align-right ${x.balance<0?'negative':''}"><strong>${money(x.balance)}</strong></td><td>${x.oldest?`<strong>${dateLabel(x.oldest.date)}</strong><div>${esc(x.oldest.productName)}</div><div class="muted">미수 ${money(saleOutstanding(x.oldest))}</div>`:'-'}</td><td>${x.recentSale?`<strong>${dateLabel(x.recentSale.date)}</strong><div>${esc(x.recentSale.productName)}</div><div class="muted">${money(x.recentSale.amount)}</div>`:'-'}</td><td>${x.oldest?`<button class="detail-link" data-action="unpaidWindowDetails" data-id="${c.id}">${x.windowCount}건 · ${money(x.windowAmount)}</button>`:'-'}</td><td>${x.lastPayment?`<strong>${dateLabel(x.lastPayment.date)}</strong><div class="muted">${money(x.lastPayment.amount)}</div>`:'-'}</td><td>${x.oldest?`${x.days}일`:'-'}</td><td><div class="actions row-actions"><button class="small" data-action="editCustomer" data-id="${c.id}">수정</button>${c.status==='active'?`<button class="small" data-action="customerStatus" data-status="dormant" data-id="${c.id}">휴면</button>`:`<button class="small" data-action="customerStatus" data-status="active" data-id="${c.id}">재유치</button>`}${c.status!=='deleted'?`<button class="small" data-action="customerStatus" data-status="deleted" data-id="${c.id}">삭제</button>`:''}</div></td></tr>`}).join(''):'<tr><td colspan="9" class="empty">검색 결과가 없습니다.</td></tr>'}
    </tbody></table></div>`;
  bindSearchField('customerFilter',()=>{const ids=new Set(state.periodCustomers.filter(x=>x.periodId===activePeriodId()&&x.active).map(x=>x.customerId));return state.customers.filter(c=>ids.has(c.id));},c=>c.name,c=>`${c.code||'코드없음'} · ${c.phone||'전화없음'} · ${customerStatusLabel(c.status)}`,c=>{ui3.customer.selectedId=c.id;ui3.customer.query=c.name;renderCustomers();});
  const inp=$('#customerFilterSearch');
  if(inp){const old=inp.oninput;inp.oninput=e=>{ui3.customer.query=e.target.value;ui3.customer.selectedId='';if(old)old(e);};}
}

function renderProducts(){
  if($('#productFilterSearch')){
    ui3.product.query=$('#productFilterSearch').value.trim();
    ui3.product.selectedId=$('#productFilter').value||'';
    ui3.product.status=$('#productStatusFilter').value||'all';
  }
  let list=state.products.slice();
  if(ui3.product.status!=='all') list=list.filter(p=>p.status===ui3.product.status);
  else list=list.filter(p=>p.status!=='deleted');
  const q=norm(ui3.product.query);
  if(ui3.product.selectedId) list=list.filter(p=>p.id===ui3.product.selectedId);
  else if(q) list=list.filter(p=>norm(`${p.name}${p.code}${p.memo}`).includes(q));
  list.sort((a,b)=>a.name.localeCompare(b.name,'ko'));
  $('#productsView').innerHTML=`
    <div class="section-head"><div><h2>상품</h2><div class="muted">상품정보와 판매중지·재개 이력을 관리합니다.</div></div><button class="primary" data-action="addProduct">＋ 상품 등록</button></div>
    <div class="card toolbar">${productSearchField('productFilter',ui3.product.selectedId,'상품 검색')}<div class="field"><label>상품상태</label><select id="productStatusFilter"><option value="all" ${ui3.product.status==='all'?'selected':''}>삭제 제외 전체</option><option value="active" ${ui3.product.status==='active'?'selected':''}>판매중</option><option value="stopped" ${ui3.product.status==='stopped'?'selected':''}>판매중지</option><option value="deleted" ${ui3.product.status==='deleted'?'selected':''}>삭제</option></select></div><button class="primary" data-action="applyProductFilter">조회</button><button data-action="resetProductFilter">초기화</button></div>
    <div class="table-wrap" style="margin-top:12px"><table class="table"><thead><tr><th>상품명</th><th>코드</th><th class="align-right">가격</th><th>메모</th><th>상태/최근변경</th><th>관리</th></tr></thead><tbody>${list.length?list.map(p=>{const hist=latestHistory(p.statusHistory);return `<tr><td><strong>${esc(p.name)}</strong></td><td>${esc(p.code||'-')}</td><td class="align-right">${money(p.price||0)}</td><td>${esc(p.memo||'-')}</td><td><span class="badge ${p.status==='active'?'completed':p.status==='stopped'?'late':'cancelled'}">${productStatusLabel(p.status)}</span>${hist?`<div class="muted">${dateLabel(hist.date)} · ${esc(hist.label||productStatusLabel(hist.status))}</div>`:''}</td><td><div class="actions"><button class="small" data-action="editProduct" data-id="${p.id}">수정</button>${p.status==='active'?`<button class="small" data-action="productStatus" data-status="stopped" data-id="${p.id}">판매중지</button>`:`<button class="small" data-action="productStatus" data-status="active" data-id="${p.id}">${p.status==='deleted'?'복구':'판매재개'}</button>`}${p.status!=='deleted'?`<button class="small" data-action="productStatus" data-status="deleted" data-id="${p.id}">삭제</button>`:''}</div></td></tr>`}).join(''):'<tr><td colspan="6" class="empty">상품이 없습니다.</td></tr>'}</tbody></table></div>`;
  bindSearchField('productFilter',()=>state.products,p=>p.name,p=>`${p.code||'코드없음'} · ${money(p.price||0)} · ${productStatusLabel(p.status)}`,p=>{ui3.product.selectedId=p.id;ui3.product.query=p.name;renderProducts();});
  const inp=$('#productFilterSearch');if(inp){const old=inp.oninput;inp.oninput=e=>{ui3.product.query=e.target.value;ui3.product.selectedId='';if(old)old(e);};}
}

function editCustomerModal(id){
  const c=customer(id);if(!c)return;
  openModal('고객정보 수정',`<div class="form-grid"><div class="field"><label>고객명 *</label><input id="eCustomerName" value="${esc(c.name)}"></div><div class="field"><label>고객코드</label><input id="eCustomerCode" value="${esc(c.code||'')}"></div><div class="field"><label>전화번호</label><input id="eCustomerPhone" value="${esc(c.phone||'')}"></div><div class="field"><label>고객주소</label><input id="eCustomerAddress" value="${esc(c.address||'')}"></div><div class="field"><label>고객 등록일</label><input id="eCustomerReg" type="date" value="${c.registrationDate||today()}"></div><div class="field"><label>등록 영업기간</label><input id="eCustomerPeriod" readonly value="${esc(periodName(c.registrationPeriodId))}"></div><div class="field full"><label>고객메모</label><textarea id="eCustomerMemo">${esc(c.memo||'')}</textarea></div></div>`,{saveText:'수정 저장',onSave:()=>{const name=$('#eCustomerName').value.trim(),reg=$('#eCustomerReg').value;if(!name||!reg)return toast('고객명과 등록일을 입력해 주세요.');const p=periodForDate(reg);Object.assign(c,{name,code:$('#eCustomerCode').value.trim(),phone:formatCustomerPhone($('#eCustomerPhone').value),address:$('#eCustomerAddress').value.trim(),memo:$('#eCustomerMemo').value.trim(),registrationDate:reg,registrationPeriodId:p?.id||c.registrationPeriodId});saveState();closeModal();renderAll();toast('고객정보를 수정했습니다.');}});
  $('#eCustomerReg').onchange=()=>{$('#eCustomerPeriod').value=periodForDate($('#eCustomerReg').value)?.name||'해당 기간 없음';};
}

function customerStatusModal(id,status){
  const c=customer(id);if(!c)return;
  const label=status==='active'?'재유치':status==='dormant'?'휴면':'삭제';
  openModal(`${esc(c.name)} · ${label}`,`<div class="form-grid"><div class="field"><label>${label} 처리일 *</label><input id="fCustomerStatusDate" type="date" value="${today()}"></div><div class="field full"><label>사유/메모</label><textarea id="fCustomerStatusMemo"></textarea></div></div>`,{saveText:`${label} 처리`,onSave:()=>{const date=$('#fCustomerStatusDate').value;if(!date)return toast('처리일을 입력해 주세요.');c.status=status;c.statusHistory.push({id:uid('csh'),status,date,label,memo:$('#fCustomerStatusMemo').value.trim(),createdAt:new Date().toISOString()});saveState();closeModal();renderAll();toast(`${label} 처리했습니다.`);}});
}

function editProductModal(id){
  const p=product(id);if(!p)return;
  openModal('상품 수정',`<div class="form-grid"><div class="field"><label>상품명 *</label><input id="eProductName" value="${esc(p.name)}"></div><div class="field"><label>상품코드</label><input id="eProductCode" value="${esc(p.code||'')}"></div><div class="field"><label>상품가격</label><input id="eProductPrice" inputmode="numeric" value="${p.price||0}"></div><div class="field full"><label>상품메모</label><textarea id="eProductMemo">${esc(p.memo||'')}</textarea></div></div>`,{saveText:'수정 저장',onSave:()=>{const name=$('#eProductName').value.trim();if(!name)return toast('상품명을 입력해 주세요.');Object.assign(p,{name,code:$('#eProductCode').value.trim(),price:num($('#eProductPrice').value),memo:$('#eProductMemo').value.trim()});state.sales.filter(s=>s.productId===p.id).forEach(s=>{if(!s.productName)s.productName=p.name;});saveState();closeModal();renderAll();toast('상품을 수정했습니다.');}});
}
function productStatusModal(id,status){
  const p=product(id);if(!p)return;
  if(status==='deleted'){productDeleteModal(id);return;}
  const label=status==='active'?(p.status==='deleted'?'복구':'판매재개'):status==='stopped'?'판매중지':'삭제';
  openModal(`${esc(p.name)} · ${label}`,`<div class="form-grid"><div class="field"><label>${label} 처리일 *</label><input id="fProductStatusDate" type="date" value="${today()}"></div><div class="field full"><label>사유/메모</label><textarea id="fProductStatusMemo"></textarea></div></div>`,{saveText:`${label} 처리`,onSave:()=>{const date=$('#fProductStatusDate').value;if(!date)return toast('처리일을 입력해 주세요.');p.status=status;p.active=status==='active';p.statusHistory=p.statusHistory||[];p.statusHistory.push({id:uid('psh'),status,date,label,memo:$('#fProductStatusMemo').value.trim(),createdAt:new Date().toISOString()});saveState();closeModal();renderAll();toast(`${label} 처리했습니다.`);}});
}

function captureNoteFilters(){
  if(!$('#noteFilterCustomerSearch')) return;
  ui3.note.customerId=$('#noteFilterCustomer').value||'';
  ui3.note.customerQuery=$('#noteFilterCustomerSearch').value.trim();
  ui3.note.type=$('#noteTypeFilter3').value||'';
  ui3.note.from=$('#noteFrom3').value||'';
  ui3.note.to=$('#noteTo3').value||'';
  ui3.note.query=$('#noteSearch3').value.trim();
}
function renderNotes(){
  captureNoteFilters();
  const pid=activePeriodId();
  let notes=state.notes.filter(n=>n.periodId===pid);
  if(ui3.note.customerId) notes=notes.filter(n=>n.customerId===ui3.note.customerId);
  else if(ui3.note.customerQuery){const q=norm(ui3.note.customerQuery);notes=notes.filter(n=>norm(`${customer(n.customerId)?.name}${customer(n.customerId)?.code}`).includes(q));}
  if(ui3.note.type) notes=notes.filter(n=>n.type===ui3.note.type);
  if(ui3.note.from) notes=notes.filter(n=>n.date>=ui3.note.from);
  if(ui3.note.to) notes=notes.filter(n=>n.date<=ui3.note.to);
  if(ui3.note.query){const q=norm(ui3.note.query);notes=notes.filter(n=>norm(`${n.content}${customer(n.customerId)?.name}`).includes(q));}
  notes.sort((a,b)=>b.date.localeCompare(a.date));
  $('#notesView').innerHTML=`<div class="section-head"><div><h2>고객 메모</h2><div class="muted">고객별·유형별·날짜별로 모아보고 예정일은 상단 알림에 표시합니다.</div></div><button class="primary" data-action="addNote">＋ 메모</button></div>
    <div class="card toolbar">${customerSearchField('noteFilterCustomer',ui3.note.customerId,'고객 검색')}<div class="field"><label>유형</label><select id="noteTypeFilter3"><option value="">전체</option>${['수금','판매','반품','기타'].map(x=>`<option ${ui3.note.type===x?'selected':''}>${x}</option>`).join('')}</select></div><div class="field"><label>시작일</label><input id="noteFrom3" type="date" value="${ui3.note.from}"></div><div class="field"><label>종료일</label><input id="noteTo3" type="date" value="${ui3.note.to}"></div><div class="field"><label>내용 검색</label><input id="noteSearch3" value="${esc(ui3.note.query)}" placeholder="메모 내용"></div><button class="primary" data-action="applyNoteFilter">조회</button><button data-action="resetNoteFilter">초기화</button></div>
    <div class="card" style="margin-top:12px">${notes.length?`<div class="list">${notes.map(n=>`<div class="list-item"><div class="main"><div class="title"><button class="customer-link" data-action="customerDetail" data-id="${n.customerId}">${esc(customer(n.customerId)?.name||'-')}</button> · <span class="badge note">${esc(n.type)}</span> ${n.done?'<span class="badge completed">완료</span>':n.dueDate?statusBadge(n):''}</div><div class="sub">입력 ${dateLabel(n.date)}${n.dueDate?` · ${n.done?'완료':'예정'} ${dateLabel(n.dueDate)}`:''} · ${esc(n.content)}</div></div><div class="actions"><button class="small" data-action="editNote" data-id="${n.id}">수정</button>${n.done?`<button class="small" data-action="reopenNote" data-id="${n.id}">미완료로</button>`:`<button class="small primary" data-action="completeNote3" data-id="${n.id}">완료</button>`}<button class="small" data-action="deleteNote" data-id="${n.id}">삭제</button></div></div>`).join('')}</div>`:'<div class="empty">메모가 없습니다.</div>'}</div>`;
  bindCustomerSearch('noteFilterCustomer',c=>{ui3.note.customerId=c.id;ui3.note.customerQuery=c.name;renderNotes();});
  const inp=$('#noteFilterCustomerSearch');if(inp){const old=inp.oninput;inp.oninput=e=>{ui3.note.customerQuery=e.target.value;ui3.note.customerId='';if(old)old(e);};}
 addExcelButton('notesView',()=>downloadXlsx('고객메모',[{name:'고객메모',headers:['입력일','고객명','고객코드','유형','예정일','완료일','상태','메모'],rows:notes.map(n=>[n.date||'',customer(n.customerId)?.name||'',String(customer(n.customerId)?.code||''),n.type,n.dueDate||'',n.completionDate||'',n.done?'완료':n.dueDate&&n.dueDate<today()?'지연':'미완료',n.content||''])}]));
}

function bindMultiSearch(base,items,getText,getSub,selectedSet,onChange){
  const input=$(`#${base}Search`),list=$(`#${base}Suggestions`);if(!input||!list)return;
  const draw=()=>{const q=norm(input.value);const found=items().filter(x=>!selectedSet.has(x.id)&&(!q||norm(`${getText(x)} ${getSub(x)}`).includes(q))).slice(0,40);list.innerHTML=found.length?found.map(x=>`<button type="button" class="suggestion" data-value="${x.id}"><strong>${esc(getText(x))}</strong><span>${esc(getSub(x))}</span></button>`).join(''):'<div class="suggestion-empty">검색 결과 없음</div>';list.classList.add('open');$$('.suggestion',list).forEach(b=>b.onmousedown=e=>{e.preventDefault();selectedSet.add(b.dataset.value);input.value='';list.classList.remove('open');onChange();});};
  input.onfocus=draw;input.oninput=draw;input.onblur=()=>setTimeout(()=>list.classList.remove('open'),150);
}
function selectedChips(set,lookup,removeAction){
  return [...set].map(id=>{const x=lookup(id);return x?`<span class="filter-chip">${esc(x.name)} <button type="button" data-action="${removeAction}" data-id="${id}">×</button></span>`:'';}).join('')||'<span class="muted">전체</span>';
}
function captureStatsControls(){
  if(!$('#statsFrom3')) return;
  ui3.stats.from=$('#statsFrom3').value||'';ui3.stats.to=$('#statsTo3').value||'';
  ui3.stats.groups=new Set($$('.stats-group:checked').map(x=>x.value));
  const noteBoxes=$$('.stats-note-type'); if(noteBoxes.length) ui3.stats.noteTypes=new Set(noteBoxes.filter(x=>x.checked).map(x=>x.value));
  const txBoxes=$$('.stats-tx-type'); if(txBoxes.length) ui3.stats.transactionTypes=new Set(txBoxes.filter(x=>x.checked).map(x=>x.value));
}
function statsFilteredData(){
  const pid=activePeriodId(),s=ui3.stats;
  const from=s.from||state.periods.find(p=>p.id===pid)?.startDate||'',to=s.to||today();
  const customerOk=id=>!s.customerIds.size||s.customerIds.has(id);
  const productOk=id=>!s.productIds.size||s.productIds.has(id);
  const sales=state.sales.filter(x=>x.periodId===pid&&x.date>=from&&x.date<=to&&customerOk(x.customerId)&&productOk(x.productId));
  const saleIds=new Set(sales.map(x=>x.id));
  const returns=state.returns.filter(x=>x.periodId===pid&&x.status==='completed'&&x.completionDate>=from&&x.completionDate<=to&&customerOk(x.customerId)&&saleIds.has(x.saleId));
  const payments=state.payments.filter(x=>x.periodId===pid&&x.date>=from&&x.date<=to&&customerOk(x.customerId));
  const notes=state.notes.filter(x=>x.periodId===pid&&x.date>=from&&x.date<=to&&customerOk(x.customerId)&&(!s.groups.has('memo')||s.noteTypes.has(x.type)));
  return {pid,from,to,sales,returns,payments,notes};
}
function groupBy(arr,keyFn){const m=new Map();arr.forEach(x=>{const k=keyFn(x);if(!m.has(k))m.set(k,[]);m.get(k).push(x);});return m;}
function renderStats(){
  captureStatsControls();
  const s=ui3.stats;const d=statsFilteredData();
  const totalSales=d.sales.reduce((a,x)=>a+num(x.amount),0),totalRet=d.returns.reduce((a,x)=>a+num(x.amount),0),totalPay=d.payments.reduce((a,x)=>a+num(x.amount),0);
  const selectedTx=s.transactionTypes;
  const selectedCount=(selectedTx.has('sale')?d.sales.length:0)+(selectedTx.has('return')?d.returns.length:0)+(selectedTx.has('payment')?d.payments.length:0);
  const selectedAmount=(selectedTx.has('sale')?totalSales:0)+(selectedTx.has('return')?totalRet:0)+(selectedTx.has('payment')?totalPay:0);
  let result='';
  if(s.groups.has('product')){
    const rows=new Map();
    d.sales.forEach(x=>{if(!rows.has(x.productId))rows.set(x.productId,{name:x.productName||product(x.productId)?.name||'-',sales:0,returns:0,payments:0,balance:0,count:0});const r=rows.get(x.productId);r.sales+=num(x.amount);r.count++;});
    d.returns.forEach(x=>{const sale=state.sales.find(y=>y.id===x.saleId);if(!sale)return;if(!rows.has(sale.productId))rows.set(sale.productId,{name:sale.productName||'-',sales:0,returns:0,payments:0,balance:0,count:0});rows.get(sale.productId).returns+=num(x.amount);});
    d.payments.forEach(p=>(p.allocations||[]).forEach(a=>{const sale=state.sales.find(x=>x.id===a.saleId);if(!sale||!rows.has(sale.productId))return;rows.get(sale.productId).payments+=num(a.amount);}));
    rows.forEach(r=>r.balance=r.sales-r.returns-r.payments);
    result+=`<div class="section-head"><h3>판매물품별</h3></div><div class="table-wrap"><table class="table"><thead><tr><th>상품</th><th>판매건수</th><th class="align-right">판매</th><th class="align-right">반품</th><th class="align-right">배정수금</th><th class="align-right">미수</th></tr></thead><tbody>${rows.size?[...rows.values()].sort((a,b)=>b.sales-a.sales).map(r=>`<tr><td>${esc(r.name)}</td><td>${r.count}건</td><td class="align-right">${money(r.sales)}</td><td class="align-right">${money(r.returns)}</td><td class="align-right">${money(r.payments)}</td><td class="align-right ${r.balance<0?'negative':''}">${money(r.balance)}</td></tr>`).join(''):'<tr><td colspan="6" class="empty">자료가 없습니다.</td></tr>'}</tbody></table></div>`;
  }
  if(s.groups.has('customer')){
    const ids=new Set([...d.sales.map(x=>x.customerId),...d.payments.map(x=>x.customerId),...d.returns.map(x=>x.customerId)]);
    result+=`<div class="section-head"><h3>고객별</h3></div><div class="table-wrap"><table class="table"><thead><tr><th>고객</th><th class="align-right">판매</th><th class="align-right">반품</th><th class="align-right">수금</th><th class="align-right">기간차액</th></tr></thead><tbody>${ids.size?[...ids].map(id=>{const sa=d.sales.filter(x=>x.customerId===id).reduce((a,x)=>a+num(x.amount),0),re=d.returns.filter(x=>x.customerId===id).reduce((a,x)=>a+num(x.amount),0),pa=d.payments.filter(x=>x.customerId===id).reduce((a,x)=>a+num(x.amount),0),bal=sa-re-pa;return `<tr><td><button class="customer-link" data-action="customerDetail" data-id="${id}">${esc(customer(id)?.name||'-')}</button></td><td class="align-right">${money(sa)}</td><td class="align-right">${money(re)}</td><td class="align-right">${money(pa)}</td><td class="align-right ${bal<0?'negative':''}">${money(bal)}</td></tr>`;}).join(''):'<tr><td colspan="5" class="empty">자료가 없습니다.</td></tr>'}</tbody></table></div>`;
  }
  if(s.groups.has('memo')){
    const g=groupBy(d.notes,x=>x.type);
    result+=`<div class="section-head"><h3>메모별</h3></div><div class="table-wrap"><table class="table"><thead><tr><th>유형</th><th>전체</th><th>완료</th><th>미완료</th><th>지연</th></tr></thead><tbody>${g.size?[...g.entries()].map(([k,v])=>`<tr><td>${esc(k)}</td><td>${v.length}건</td><td>${v.filter(x=>x.done).length}건</td><td>${v.filter(x=>!x.done).length}건</td><td>${v.filter(x=>!x.done&&x.dueDate&&x.dueDate<today()).length}건</td></tr>`).join(''):'<tr><td colspan="5" class="empty">메모가 없습니다.</td></tr>'}</tbody></table></div>`;
  }
  if(s.groups.has('transaction')){
    const rows=[['판매',d.sales.length,totalSales],['반품',d.returns.length,totalRet],['수금',d.payments.length,totalPay]].filter((_,i)=>selectedTx.has(['sale','return','payment'][i]));
    result+=`<div class="section-head"><h3>거래유형별</h3></div><div class="table-wrap"><table class="table"><thead><tr><th>유형</th><th>건수</th><th class="align-right">금액</th></tr></thead><tbody>${rows.length?rows.map(r=>`<tr><td>${r[0]}</td><td>${r[1]}건</td><td class="align-right">${money(r[2])}</td></tr>`).join(''):'<tr><td colspan="3" class="empty">선택한 거래유형이 없습니다.</td></tr>'}</tbody></table></div>`;
  }
  $('#statsView').innerHTML=`<div class="section-head"><div><h2>통계</h2><div class="muted">조회기준과 세부 필터를 여러 개 동시에 선택할 수 있습니다.</div></div></div>
    <div class="card stats-panel"><div class="form-grid"><div class="field"><label>시작일</label><input id="statsFrom3" type="date" value="${s.from||d.from}"></div><div class="field"><label>종료일</label><input id="statsTo3" type="date" value="${s.to||d.to}"></div><div class="field full"><label>조회 기준 · 중복 선택</label><div class="filter-checks">${[['product','판매물품별'],['customer','고객별'],['memo','메모별'],['transaction','거래유형별']].map(([v,l])=>`<label><input class="stats-group" type="checkbox" value="${v}" ${s.groups.has(v)?'checked':''}> ${l}</label>`).join('')}</div></div>
    ${s.groups.has('product')?`<div class="field full"><label>판매물품 필터 · 여러 상품 선택 가능</label><div class="multi-search search-field"><input id="statsProductSearch" autocomplete="off" placeholder="상품명 한두 글자 입력"><div id="statsProductSuggestions" class="suggestion-list"></div></div><div class="selected-chips">${selectedChips(s.productIds,product,'removeStatsProduct')}</div></div>`:''}
    ${s.groups.has('customer')?`<div class="field full"><label>고객 필터 · 여러 고객 선택 가능</label><div class="multi-search search-field"><input id="statsCustomerSearch" autocomplete="off" placeholder="고객명 한두 글자 입력"><div id="statsCustomerSuggestions" class="suggestion-list"></div></div><div class="selected-chips">${selectedChips(s.customerIds,customer,'removeStatsCustomer')}</div></div>`:''}
    ${s.groups.has('memo')?`<div class="field full"><label>메모유형 필터 · 중복 선택</label><div class="filter-checks">${['수금','판매','반품','기타'].map(v=>`<label><input class="stats-note-type" type="checkbox" value="${v}" ${s.noteTypes.has(v)?'checked':''}> ${v}</label>`).join('')}</div></div>`:''}
    ${s.groups.has('transaction')?`<div class="field full"><label>거래유형 필터 · 중복 선택</label><div class="filter-checks">${[['sale','판매'],['payment','수금'],['return','반품']].map(([v,l])=>`<label><input class="stats-tx-type" type="checkbox" value="${v}" ${s.transactionTypes.has(v)?'checked':''}> ${l}</label>`).join('')}</div></div>`:''}
    </div><div class="actions stats-actions"><button class="primary" data-action="applyStats">조회</button><button data-action="resetStatsFilters">필터 초기화</button></div></div>
    <div class="grid cards stats-summary">${metric('선택 거래 건수',selectedCount,false).replace(money(selectedCount),`${selectedCount.toLocaleString()}건`)}${metric('선택 금액 합계',selectedAmount)}${metric('판매총액',totalSales)}${metric('수금총액',totalPay)}</div>${result}`;
  $$('.stats-group').forEach(ch=>ch.onchange=()=>{captureStatsControls();renderStats();});
  bindMultiSearch('statsProduct',()=>state.products.filter(p=>p.status!=='deleted'),p=>p.name,p=>`${p.code||'코드없음'} · ${money(p.price||0)}`,s.productIds,renderStats);
  bindMultiSearch('statsCustomer',()=>currentPeriodCustomers(),c=>c.name,c=>`${c.code||'코드없음'} · ${c.phone||'전화없음'}`,s.customerIds,renderStats);
 addExcelButton('statsView',()=>{const tables=$$('#statsView .table-wrap table');const sheets=tables.map((t,i)=>statsExportSheet(t,t.closest('.table-wrap')?.previousElementSibling?.querySelector('h3')?.textContent||'통계'+(i+1)));sheets.unshift({name:'조회 요약',headers:['영업기간','시작일','종료일','판매총액','반품총액','수금총액'],rows:[[periodName(d.pid),d.from,d.to,totalSales,totalRet,totalPay]]});return downloadXlsx('통계',sheets);});
}

function bindReturnSaleSearch(customerBase,searchId,listId){
  const input=$(`#${searchId}`),suggestions=$(`#${searchId}Suggestions`);if(!input||!suggestions)return;
  const getOpen=()=>{const cid=$(`#${customerBase}`).value;return customerSales(cid,activePeriodId()).filter(s=>Math.max(0,num(s.amount)-completedReturnsForSale(s.id)-scheduledReturnsForSale(s.id))>0);};
  const drawSuggestions=()=>{const q=norm(input.value);const map=new Map();getOpen().forEach(s=>{const key=s.productId||s.productName;if(!map.has(key))map.set(key,{id:key,name:s.productName,code:product(s.productId)?.code||'',count:0});map.get(key).count++;});const rows=[...map.values()].filter(x=>!q||norm(`${x.name}${x.code}`).includes(q));suggestions.innerHTML=rows.length?rows.map(x=>`<button type="button" class="suggestion" data-name="${esc(x.name)}"><strong>${esc(x.name)}</strong><span>${esc(x.code||'코드없음')} · 판매건 ${x.count}건</span></button>`).join(''):'<div class="suggestion-empty">검색 결과 없음</div>';suggestions.classList.add('open');$$('.suggestion',suggestions).forEach(b=>b.onmousedown=e=>{e.preventDefault();input.value=b.dataset.name;suggestions.classList.remove('open');drawReturnSaleList(customerBase,searchId,listId);});};
  input.onfocus=drawSuggestions;input.oninput=()=>{drawSuggestions();drawReturnSaleList(customerBase,searchId,listId);};input.onblur=()=>setTimeout(()=>suggestions.classList.remove('open'),150);
}
function drawReturnSaleList(customerBase,searchId,listId){
  const cid=$(`#${customerBase}`)?.value||'',q=norm($(`#${searchId}`)?.value||'');
  const sales=customerSales(cid,activePeriodId()).filter(s=>Math.max(0,num(s.amount)-completedReturnsForSale(s.id)-scheduledReturnsForSale(s.id))>0&&(!q||norm(`${s.productName}${product(s.productId)?.code||''}`).includes(q))).sort((a,b)=>a.date.localeCompare(b.date));
  const box=$(`#${listId}`);if(!box)return;box.innerHTML=sales.length?sales.map(s=>`<label class="check-row"><span><strong>${esc(s.productName)}</strong><span class="muted"> · ${dateLabel(s.date)} · 가능 ${money(Math.max(0,num(s.amount)-completedReturnsForSale(s.id)-scheduledReturnsForSale(s.id)))}</span></span><input type="radio" name="returnSaleChoice" value="${s.id}"></label>`).join(''):'<div class="empty">반품 가능한 판매건이 없습니다.</div>';
}
function returnPickerModal(mode='scheduled',customerId=''){
  openModal(mode==='completed'?'반품 입력':'반품예정 입력',`<div class="form-grid">${customerSearchField('fReturnPickCustomer',customerId)}<div class="field full search-field"><label>판매상품 검색</label><input id="fReturnSaleSearch" autocomplete="off" placeholder="커서를 누르거나 상품명 한두 글자 입력"><div id="fReturnSaleSearchSuggestions" class="suggestion-list"></div></div><div class="field full"><label>반품할 판매건 *</label><div id="fReturnSaleList" class="check-list"></div></div></div>`,{saveText:'선택',onSave:()=>{const saleId=$('input[name="returnSaleChoice"]:checked')?.value;if(!saleId)return toast('반품할 판매건을 선택해 주세요.');closeModal();returnModal(saleId,null,mode);}});
  const refresh=()=>{$('#fReturnSaleSearch').value='';drawReturnSaleList('fReturnPickCustomer','fReturnSaleSearch','fReturnSaleList');};
  bindCustomerSearch('fReturnPickCustomer',refresh);bindReturnSaleSearch('fReturnPickCustomer','fReturnSaleSearch','fReturnSaleList');drawReturnSaleList('fReturnPickCustomer','fReturnSaleSearch','fReturnSaleList');
}

function completeSingleOpenNote(customerId,type,completionDate){
  const candidates=state.notes.filter(n=>n.customerId===customerId&&n.type===type&&!n.done&&n.dueDate);
  const exact=candidates.filter(n=>n.dueDate===completionDate);
  const targets=exact.length?exact:(candidates.length===1?candidates:[]);
  targets.forEach(n=>{n.originalDueDate=n.originalDueDate||n.dueDate;n.dueDate=completionDate;n.completionDate=completionDate;n.done=true;n.status='completed';n.statusHistory=n.statusHistory||[];n.statusHistory.push({status:'completed',date:completionDate,label:`${type} 완료 자동연동`});});
  return targets.length;
}
function completeMatchingNotes(customerId,type,completionDate,originalDueDate='',sourcePlanId=''){
  const exact=state.notes.filter(n=>n.customerId===customerId&&n.type===type&&!n.done&&(sourcePlanId&&n.sourcePlanId===sourcePlanId||originalDueDate&&n.dueDate===originalDueDate));
  exact.forEach(n=>{n.originalDueDate=n.originalDueDate||n.dueDate;n.dueDate=completionDate;n.completionDate=completionDate;n.done=true;n.status='completed';n.statusHistory=n.statusHistory||[];n.statusHistory.push({status:'completed',date:completionDate,label:`${type} 완료 자동연동`});});
  return exact.length;
}
function completeDue(kind,id){
  const item=kind==='paymentPlan'?state.paymentPlans.find(x=>x.id===id):kind==='returnPlan'?state.returns.find(x=>x.id===id):state.notes.find(x=>x.id===id);if(!item)return;
  if(kind==='notePlan'){
    openModal('메모예정 완료',`<div class="help">기존 예정일은 <strong>${dateLabel(item.dueDate)}</strong>입니다.<br>실제 완료일로 예정일을 바꾸고 완료 처리합니다.</div><div class="field" style="margin-top:12px"><label>실제 완료일 *</label><input id="fCompleteDate" type="date" value="${today()}"></div>`,{saveText:'완료 처리',onSave:()=>{const d=$('#fCompleteDate').value;if(!d)return toast('완료일을 입력해 주세요.');item.originalDueDate=item.originalDueDate||item.dueDate;item.dueDate=d;item.completionDate=d;item.done=true;item.status='completed';saveState();closeModal();renderAll();toast('완료 처리했습니다. 상단 오늘 완료에 표시됩니다.');}});return;
  }
  const title=kind==='paymentPlan'?'수금예정 완료':'반품예정 완료';
  openModal(title,`<div class="help">기존 예정일은 <strong>${dateLabel(item.dueDate)}</strong>입니다.<br>일찍 완료한 경우에도 실제 완료일을 입력하면 예정일이 완료일로 바뀌고 기존 예정일은 이력으로 남습니다.</div><div class="form-grid" style="margin-top:12px"><div class="field"><label>실제 완료일 *</label><input id="fCompleteDate" type="date" value="${today()}"></div><div class="field"><label>실제 완료금액 *</label><input id="fCompleteAmount" inputmode="numeric" value="${item.amount}"></div></div>`,{saveText:'완료 처리',onSave:()=>{const completionDate=$('#fCompleteDate').value,amount=num($('#fCompleteAmount').value);if(!completionDate||amount<=0)return toast('완료일과 금액을 확인해 주세요.');const original=item.originalDueDate||item.dueDate;if(kind==='returnPlan'){const sale=state.sales.find(x=>x.id===item.saleId),max=Math.max(0,num(sale.amount)-completedReturnsForSale(sale.id));if(amount>max)return toast(`반품 가능액 ${money(max)} 이하로 입력해 주세요.`);item.originalDueDate=original;item.dueDate=completionDate;item.completionDate=completionDate;item.amount=amount;item.status='completed';completeMatchingNotes(item.customerId,'반품',completionDate,original,item.id);}else{item.originalDueDate=original;item.dueDate=completionDate;item.completionDate=completionDate;item.amount=amount;item.status='completed';let allocations=[];if(item.allocationMode==='specific'&&item.targetSaleId){const sale=state.sales.find(x=>x.id===item.targetSaleId),use=sale?Math.min(amount,saleOutstanding(sale)):0;if(use>0)allocations=[{saleId:item.targetSaleId,amount:use}];}else allocations=allocateFIFO(item.customerId,amount,item.periodId);state.payments.push({id:uid('pay'),periodId:item.periodId,customerId:item.customerId,date:completionDate,amount,method:'예정완료',allocationMode:item.allocationMode||'fifo',allocations,memo:item.memo||'',sourcePlanId:item.id,createdAt:today()});completeMatchingNotes(item.customerId,'수금',completionDate,original,item.id);}saveState();closeModal();renderAll();toast('완료 처리했습니다. 상단 오늘 완료에 표시됩니다.');}});
}

function customerStatusHistoryHtml(c){
  const rows=(c.statusHistory||[]).slice().sort((a,b)=>(b.date||'').localeCompare(a.date||''));
  return rows.length?`<div class="history-list">${rows.map(h=>`<div><strong>${dateLabel(h.date)}</strong> · ${esc(h.label||customerStatusLabel(h.status))}${h.memo?` · ${esc(h.memo)}`:''}</div>`).join('')}</div>`:'<div class="muted">상태변경 이력이 없습니다.</div>';
}
function customerEvents(customerId){
  const events=[];
  state.sales.filter(x=>x.customerId===customerId).forEach(x=>events.push({date:x.date,type:'sale',kind:'sale',obj:x,status:'completed',amount:num(x.amount),label:x.productName||'판매'}));
  state.payments.filter(x=>x.customerId===customerId).forEach(x=>events.push({date:x.date,type:'payment',kind:'payment',obj:x,status:'completed',amount:num(x.amount),label:x.method||'수금'}));
  state.paymentPlans.filter(x=>x.customerId===customerId).forEach(x=>events.push({date:x.status==='completed'?x.completionDate:x.dueDate,type:'payment',kind:'plan',obj:x,status:x.status,amount:num(x.amount),label:'수금예정'}));
  state.returns.filter(x=>x.customerId===customerId).forEach(x=>events.push({date:x.status==='completed'?x.completionDate:x.dueDate,type:'return',kind:'return',obj:x,status:x.status,amount:num(x.amount),label:x.productName||'반품'}));
  return events.sort((a,b)=>(b.date||'').localeCompare(a.date||''));
}
function filteredCustomerEvents(customerId,types=customerDetailContext.types){ return customerEvents(customerId).filter(e=>types.has(e.type)); }
function customerDetailSummary(events){
  const actual=events.filter(e=>e.status==='completed');
  const scheduled=events.filter(e=>e.status==='scheduled');
  return {count:events.length,actualCount:actual.length,scheduledCount:scheduled.length,actualAmount:actual.reduce((a,e)=>a+e.amount,0),scheduledAmount:scheduled.reduce((a,e)=>a+e.amount,0)};
}
function customerDetailModal(customerId,keepTypes=false){
  const c=customer(customerId);if(!c)return;
  if(!keepTypes||customerDetailContext.customerId!==customerId) customerDetailContext={customerId,types:new Set(['sale','payment','return'])};
  const types=customerDetailContext.types,events=filteredCustomerEvents(customerId,types),summary=customerDetailSummary(events),balance=customerBalance(c.id),oldest=oldestUnpaid(c.id),notes=state.notes.filter(x=>x.customerId===c.id).sort((a,b)=>b.date.localeCompare(a.date));
  const allChecked=types.size===3;
  openModal(`${esc(c.name)} 거래내역`,`<div class="customer-hero"><div class="mini-card"><div class="label">고객</div><div class="value">${esc(c.name)}</div><div class="muted">${esc(c.code||'-')} · ${esc(c.phone||'-')}</div></div><div class="mini-card"><div class="label">누적잔액</div><div class="value ${balance<0?'negative':''}">${money(balance)}</div></div><div class="mini-card"><div class="label">가장 오래된 미수</div><div class="value">${oldest?dateLabel(oldest.date):'-'}</div></div><div class="mini-card"><div class="label">미수 경과</div><div class="value">${oldest?`${daysBetween(oldest.date)}일`:'-'}</div></div></div>
    <div class="customer-info"><div><span>주소</span><strong>${esc(c.address||'-')}</strong></div><div><span>고객 등록일</span><strong>${dateLabel(c.registrationDate)}</strong></div><div><span>등록 영업기간</span><strong>${esc(periodName(c.registrationPeriodId))}</strong></div><div><span>상태</span><strong>${customerStatusLabel(c.status)}</strong></div><div class="full"><span>고객메모</span><strong>${esc(c.memo||'-')}</strong></div></div>
    <div class="actions detail-main-actions"><button class="primary" data-action="transactionForCustomer" data-id="${c.id}">＋ 거래 입력</button><button data-action="noteForCustomer" data-id="${c.id}">＋ 메모</button><button data-action="editCustomer" data-id="${c.id}">고객정보 수정</button></div>
    <div class="section-head"><h3>거래 필터</h3><div class="actions"><button class="small" data-action="exportCustomerExcel" data-id="${c.id}">엑셀 다운로드</button><button class="small" data-action="exportCustomerImage" data-id="${c.id}">이미지 다운로드</button></div></div>
    <div class="card detail-filter-card"><div class="filter-checks"><label><input id="detailFilterAll" type="checkbox" ${allChecked?'checked':''}> 전체</label><label><input class="detail-type" type="checkbox" value="sale" ${types.has('sale')?'checked':''}> 판매만</label><label><input class="detail-type" type="checkbox" value="payment" ${types.has('payment')?'checked':''}> 수금만</label><label><input class="detail-type" type="checkbox" value="return" ${types.has('return')?'checked':''}> 반품만</label></div><div class="detail-summary"><span>선택한 필터 <strong>${summary.count}건</strong></span><span>확정금액 합계 <strong>${money(summary.actualAmount)}</strong></span><span>예정 <strong>${summary.scheduledCount}건 · ${money(summary.scheduledAmount)}</strong></span></div></div>
    <div class="section-head"><h3>선택한 거래내역</h3><span class="muted">여러 필터를 동시에 선택할 수 있습니다.</span></div><div class="timeline">${events.length?events.map(e=>renderTimeline({kind:e.kind,obj:e.obj})).join(''):'<div class="empty">선택한 필터에 해당하는 거래가 없습니다.</div>'}</div>
    <div class="section-head"><h3>고객 메모</h3><span class="muted">${notes.length}건</span></div><div class="card compact-card">${notes.length?`<div class="list">${notes.map(n=>`<div class="list-item"><div class="main"><div class="title"><span class="badge note">${esc(n.type)}</span> ${n.done?'<span class="badge completed">완료</span>':n.dueDate?statusBadge(n):''}</div><div class="sub">입력 ${dateLabel(n.date)}${n.dueDate?` · ${n.done?'완료':'예정'} ${dateLabel(n.dueDate)}`:''} · ${esc(n.content)}</div></div><button class="small" data-action="editNote" data-id="${n.id}">수정</button></div>`).join('')}</div>`:'<div class="empty">등록된 메모가 없습니다.</div>'}</div>
    <div class="section-head"><h3>고객 상태이력</h3></div><div class="card">${customerStatusHistoryHtml(c)}</div>`,{wide:true});
  $('#detailFilterAll').onchange=e=>{customerDetailContext.types=e.target.checked?new Set(['sale','payment','return']):new Set();customerDetailModal(customerId,true);};
  $$('.detail-type').forEach(ch=>ch.onchange=()=>{const set=new Set($$('.detail-type:checked').map(x=>x.value));customerDetailContext.types=set;customerDetailModal(customerId,true);});
}

function detailRowsForExport(customerId){
  return filteredCustomerEvents(customerId).map(e=>{
    const x=e.obj;
    return {날짜:e.date||'',구분:e.type==='sale'?'판매':e.type==='payment'?(e.kind==='plan'?'수금예정':'수금'):(x.status==='scheduled'?'반품예정':'반품'),상태:e.status==='scheduled'?'예정':'완료',상품:e.type==='sale'||e.type==='return'?(x.productName||''):'',내용:e.type==='payment'?(x.method||x.memo||''):(x.memo||''),금액:e.amount};
  });
}
function downloadBlob(blob,name){const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);}
function exportCustomerExcel(customerId){
 const c=customer(customerId),rows=detailRowsForExport(customerId);if(!c||!rows.length)return toast('다운로드할 내역이 없습니다.');
 const headers=['날짜','구분','상태','상품','내용','금액'];
 return downloadXlsx(c.name+'_거래내역',[{name:'거래내역',headers,rows:rows.map(r=>headers.map(h=>h==='금액'?num(r[h]):r[h]??''))}]);
}
function exportCustomerImage(customerId){
  const c=customer(customerId),rows=detailRowsForExport(customerId);if(!c||!rows.length)return toast('다운로드할 내역이 없습니다.');
  const width=1200,rowH=38,headerH=110,height=Math.min(16000,headerH+rowH*(rows.length+1)+40),canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;const ctx=canvas.getContext('2d');ctx.fillStyle='#ffffff';ctx.fillRect(0,0,width,height);ctx.fillStyle='#111827';ctx.font='bold 28px sans-serif';ctx.fillText(`${c.name} 거래내역`,28,40);ctx.font='16px sans-serif';ctx.fillStyle='#6b7280';ctx.fillText(`출력일 ${today()} · 필터 ${[...customerDetailContext.types].map(x=>({sale:'판매',payment:'수금',return:'반품'})[x]).join(', ')}`,28,70);
  const cols=[{k:'날짜',x:28,w:150},{k:'구분',x:178,w:130},{k:'상태',x:308,w:110},{k:'상품',x:418,w:260},{k:'내용',x:678,w:290},{k:'금액',x:968,w:200}];let y=headerH;ctx.fillStyle='#f3f4f6';ctx.fillRect(20,y-rowH+4,width-40,rowH);ctx.fillStyle='#111827';ctx.font='bold 15px sans-serif';cols.forEach(col=>ctx.fillText(col.k,col.x,y-10));ctx.font='14px sans-serif';rows.forEach((r,i)=>{y=headerH+rowH*(i+1);ctx.strokeStyle='#e5e7eb';ctx.beginPath();ctx.moveTo(20,y-rowH+4);ctx.lineTo(width-20,y-rowH+4);ctx.stroke();ctx.fillStyle='#111827';cols.forEach(col=>{let text=col.k==='금액'?money(r[col.k]):String(r[col.k]||'');while(ctx.measureText(text).width>col.w-12&&text.length>1)text=text.slice(0,-2)+'…';ctx.textAlign=col.k==='금액'?'right':'left';ctx.fillText(text,col.k==='금액'?col.x+col.w-10:col.x,y-10);});});ctx.textAlign='left';canvas.toBlob(blob=>downloadBlob(blob,`${c.name}_거래내역_${today()}.png`),'image/png');
}



/* =========================
   4차 고객목록·기간필터·상세조회 보강
   ========================= */
if (!ui3.customer.viewMode) ui3.customer.viewMode='receivables';
if (!ui3.customer.directory || typeof ui3.customer.directory!=='object') ui3.customer.directory={query:'',selectedId:'',status:'all',periodIds:new Set([activePeriodId()])};
if (!(ui3.customer.directory.periodIds instanceof Set)) ui3.customer.directory.periodIds=new Set([activePeriodId()]);

function ensureV3State(){
  state.customers.forEach(c=>{
    if(c.status==='inactive') c.status='dormant';
    if(!['active','dormant','reactivated','deleted'].includes(c.status)) c.status='active';
    if(!Array.isArray(c.statusHistory)) c.statusHistory=[];
    c.address=c.address||''; c.memo=c.memo||'';
    c.dormantDate=c.dormantDate||''; c.reactivationDate=c.reactivationDate||'';
  });
  state.products.forEach(p=>{
    if(!Array.isArray(p.statusHistory)) p.statusHistory=[];
    if(!p.status) p.status=p.active===false?'stopped':'active';
    if(!['active','stopped','deleted'].includes(p.status)) p.status='active';
    p.active=p.status==='active';
  });
  state.notes.forEach(n=>{if(!Array.isArray(n.statusHistory))n.statusHistory=[];});
  if(!Array.isArray(state.deletionHistory)) state.deletionHistory=[];
  state.version=4.3;
}
function customerStatusLabel(status){return ({active:'거래중',dormant:'휴면',reactivated:'재유치',deleted:'삭제'})[status]||status;}
function customerStatusBadge(status){
  const cls=status==='active'?'completed':status==='reactivated'?'scheduled':status==='dormant'?'late':'cancelled';
  return `<span class="badge ${cls}">${customerStatusLabel(status)}</span>`;
}
function periodIdsForCustomer(customerId){
  return state.periodCustomers.filter(x=>x.customerId===customerId&&x.active).map(x=>x.periodId);
}
function periodNamesForCustomer(customerId){
  return periodIdsForCustomer(customerId).map(periodName).filter(x=>x&&x!=='-');
}
function selectedCustomerPeriodIds(){
  const d=ui3.customer.directory;
  if(!(d.periodIds instanceof Set)||!d.periodIds.size)d.periodIds=new Set([activePeriodId()]);
  return d.periodIds;
}
function customersInPeriods(periodIds=selectedCustomerPeriodIds()){
  const ids=new Set(state.periodCustomers.filter(x=>periodIds.has(x.periodId)&&x.active).map(x=>x.customerId));
  return state.customers.filter(c=>ids.has(c.id));
}
function customerViewSwitchHtml(){
  const mode=ui3.customer.viewMode||'receivables';
  return `<div class="customer-view-switch" role="group" aria-label="고객 조회 방식"><button data-action="setCustomerView" data-mode="receivables" class="${mode==='receivables'?'primary':''}">미수 현황</button><button data-action="setCustomerView" data-mode="directory" class="${mode==='directory'?'primary':''}">고객 목록</button></div>`;
}
function captureCustomerFilters(){
  if((ui3.customer.viewMode||'receivables')==='directory'){
    const d=ui3.customer.directory;
    if(!$('#customerListFilterSearch'))return;
    d.query=$('#customerListFilterSearch').value.trim();
    d.selectedId=$('#customerListFilter').value||'';
    d.status=$('#customerListStatusFilter').value||'all';
    const checked=new Set($$('.customer-period-filter:checked').map(x=>x.value));
    if(checked.size)d.periodIds=checked;
    return;
  }
  if(!$('#customerReceivableFilterSearch'))return;
  ui3.customer.query=$('#customerReceivableFilterSearch').value.trim();
  ui3.customer.selectedId=$('#customerReceivableFilter').value||'';
  ui3.customer.days=$('#daysFilter3').value||'';
  ui3.customer.daysMode=$('#daysMode3').value||'gte';
  ui3.customer.sort=$('#customerSort3').value||'oldest';
  ui3.customer.status=$('#customerStatusFilter3').value||'all';
}
function customerPeriodFilterHtml(){
  const selected=selectedCustomerPeriodIds();
  const all=state.periods.length>0&&selected.size===state.periods.length;
  return `<div class="field full period-filter-panel"><label>영업기간별 고객 필터 · 중복 선택</label><div class="filter-checks"><label><input id="customerPeriodAll" type="checkbox" ${all?'checked':''}> 전체 영업기간</label>${state.periods.slice().sort((a,b)=>b.startDate.localeCompare(a.startDate)).map(p=>`<label><input class="customer-period-filter" type="checkbox" value="${p.id}" ${selected.has(p.id)?'checked':''}> ${esc(p.name)}</label>`).join('')}</div></div>`;
}
function customerManagementButtons(c){
  return `<div class="actions row-actions"><button class="small" data-action="editCustomer" data-id="${c.id}">수정</button>${c.status==='active'?`<button class="small" data-action="customerStatus" data-status="dormant" data-id="${c.id}">휴면</button>`:c.status==='dormant'?`<button class="small" data-action="customerStatus" data-status="reactivated" data-id="${c.id}">재유치</button>`:''}${c.status!=='deleted'?`<button class="small" data-action="customerStatus" data-status="deleted" data-id="${c.id}">삭제</button>`:`<button class="small" data-action="customerStatus" data-status="active" data-id="${c.id}">복구</button>`}</div>`;
}
function renderReceivablesCustomerView(){
  const pid=activePeriodId();
  const ids=new Set(state.periodCustomers.filter(x=>x.periodId===pid&&x.active).map(x=>x.customerId));
  let base=state.customers.filter(c=>ids.has(c.id));
  if(ui3.customer.status!=='all')base=base.filter(c=>c.status===ui3.customer.status);
  else base=base.filter(c=>c.status!=='deleted');
  let list=base.map(c=>customerSummary(c,pid));
  const q=norm(ui3.customer.query);
  if(ui3.customer.selectedId)list=list.filter(x=>x.customer.id===ui3.customer.selectedId);
  else if(q)list=list.filter(x=>norm(`${x.customer.name}${x.customer.code}${x.customer.phone}${x.customer.address}${x.customer.memo}`).includes(q));
  if(ui3.customer.days!==''){
    const d=num(ui3.customer.days);
    list=list.filter(x=>x.oldest&&(ui3.customer.daysMode==='eq'?x.days===d:x.days>=d));
  }
  list.sort((a,b)=>{
    if(ui3.customer.sort==='balance')return b.balance-a.balance;
    if(ui3.customer.sort==='name')return a.customer.name.localeCompare(b.customer.name,'ko');
    if(!a.oldest&&b.oldest)return 1;if(a.oldest&&!b.oldest)return -1;if(!a.oldest&&!b.oldest)return b.balance-a.balance;
    return a.oldest.date.localeCompare(b.oldest.date);
  });
  $('#customersView').innerHTML=`
    <div class="section-head"><div><h2>고객</h2><div class="muted">${esc(periodName(pid))} · 미수기간이 긴 고객부터 확인하거나 전체 고객목록을 따로 조회할 수 있습니다.</div></div><button class="primary" data-action="addCustomer">＋ 고객 등록</button></div>
    ${customerViewSwitchHtml()}
    <div class="card toolbar customer-toolbar">
      ${customerSearchField('customerReceivableFilter',ui3.customer.selectedId,'고객명·코드·전화번호·주소 검색')}
      <div class="field"><label>미수 경과일</label><input id="daysFilter3" type="number" min="0" value="${esc(ui3.customer.days)}" placeholder="예: 30"></div>
      <div class="field"><label>경과일 방식</label><select id="daysMode3"><option value="gte" ${ui3.customer.daysMode==='gte'?'selected':''}>입력일 이상</option><option value="eq" ${ui3.customer.daysMode==='eq'?'selected':''}>정확히 입력일</option></select></div>
      <div class="field"><label>고객상태</label><select id="customerStatusFilter3"><option value="all" ${ui3.customer.status==='all'?'selected':''}>삭제 제외 전체</option><option value="active" ${ui3.customer.status==='active'?'selected':''}>거래중</option><option value="dormant" ${ui3.customer.status==='dormant'?'selected':''}>휴면</option><option value="reactivated" ${ui3.customer.status==='reactivated'?'selected':''}>재유치</option><option value="deleted" ${ui3.customer.status==='deleted'?'selected':''}>삭제</option></select></div>
      <div class="field"><label>정렬</label><select id="customerSort3"><option value="oldest" ${ui3.customer.sort==='oldest'?'selected':''}>오래된 미수 순</option><option value="balance" ${ui3.customer.sort==='balance'?'selected':''}>잔액 큰 순</option><option value="name" ${ui3.customer.sort==='name'?'selected':''}>이름 순</option></select></div>
      <button data-action="applyCustomerFilter" class="primary">조회</button><button data-action="resetCustomerFilter">초기화</button>
    </div>
    <div class="summary-line customer-list-summary"><span>조회 고객 <strong>${list.length}명</strong></span><span>영업기간 <strong>${esc(periodName(pid))}</strong></span></div>
    <div class="table-wrap customer-table-wrap"><table class="table customer-table"><thead><tr><th>고객명/상태</th><th>코드/전화</th><th class="align-right">잔액</th><th>미수 시작 판매건</th><th>최근 판매건</th><th>미수기간 판매</th><th>최근 수금</th><th>경과일</th><th>관리</th></tr></thead><tbody>
      ${list.length?list.map(x=>{const c=x.customer;const hist=latestHistory(c.statusHistory);return `<tr><td><button class="customer-link" data-action="customerDetail" data-id="${c.id}">${esc(c.name)}</button><div class="muted">${customerStatusLabel(c.status)}${hist?` · ${dateLabel(hist.date)}`:''}</div></td><td>${esc(c.code||'-')}<div class="muted">${esc(c.phone||'-')}</div></td><td class="align-right ${x.balance<0?'negative':''}"><strong>${money(x.balance)}</strong></td><td>${x.oldest?`<strong>${dateLabel(x.oldest.date)}</strong><div>${esc(x.oldest.productName)}</div><div class="muted">미수 ${money(saleOutstanding(x.oldest))}</div>`:'-'}</td><td>${x.recentSale?`<strong>${dateLabel(x.recentSale.date)}</strong><div>${esc(x.recentSale.productName)}</div><div class="muted">${money(x.recentSale.amount)}</div>`:'-'}</td><td>${x.oldest?`<button class="detail-link" data-action="unpaidWindowDetails" data-id="${c.id}">${x.windowCount}건 · ${money(x.windowAmount)}</button>`:'-'}</td><td>${x.lastPayment?`<strong>${dateLabel(x.lastPayment.date)}</strong><div class="muted">${money(x.lastPayment.amount)}</div>`:'-'}</td><td>${x.oldest?`${x.days}일`:'-'}</td><td>${customerManagementButtons(c)}</td></tr>`}).join(''):'<tr><td colspan="9" class="empty">검색 결과가 없습니다.</td></tr>'}
    </tbody></table></div>`;
  bindSearchField('customerReceivableFilter',()=>state.customers.filter(c=>ids.has(c.id)),c=>c.name,c=>`${c.code||'코드없음'} · ${c.phone||'전화없음'} · ${c.address||'주소없음'} · ${customerStatusLabel(c.status)}`,c=>{ui3.customer.selectedId=c.id;ui3.customer.query=c.name;renderCustomers();});
  const inp=$('#customerReceivableFilterSearch');if(inp){const old=inp.oninput;inp.oninput=e=>{ui3.customer.query=e.target.value;ui3.customer.selectedId='';if(old)old(e);};}
 addExcelButton('customersView',()=>downloadXlsx('고객_미수현황',[{name:'미수현황',headers:['고객명','고객코드','전화번호','상태','잔액','미수 시작일','미수 시작상품','최근 판매일','최근 상품','미수기간 판매건수','미수기간 판매금액','최근 수금일','최근 수금액','경과일'],rows:list.map(x=>[x.customer.name,String(x.customer.code||''),String(x.customer.phone||''),customerStatusLabel(x.customer.status),x.balance,x.oldest?.date||'',x.oldest?.productName||'',x.recentSale?.date||'',x.recentSale?.productName||'',x.windowCount,x.windowAmount,x.lastPayment?.date||'',x.lastPayment?num(x.lastPayment.amount):'',x.days??''])}]));
}
function renderCustomerDirectoryView(){
  const d=ui3.customer.directory;
  const selectedPeriods=selectedCustomerPeriodIds();
  let list=customersInPeriods(selectedPeriods);
  if(d.status==='all')list=list.filter(c=>c.status!=='deleted');
  else list=list.filter(c=>c.status===d.status);
  const q=norm(d.query);
  if(d.selectedId)list=list.filter(c=>c.id===d.selectedId);
  else if(q)list=list.filter(c=>norm(`${c.name}${c.code}${c.phone}${c.address}${c.memo}`).includes(q));
  list.sort((a,b)=>a.name.localeCompare(b.name,'ko'));
  $('#customersView').innerHTML=`
    <div class="section-head"><div><h2>고객</h2><div class="muted">미수 현황은 그대로 유지하고, 이 화면에서는 고객정보만 영업기간별로 모아봅니다.</div></div><button class="primary" data-action="addCustomer">＋ 고객 등록</button></div>
    ${customerViewSwitchHtml()}
    <div class="card toolbar customer-toolbar">
      ${customerSearchField('customerListFilter',d.selectedId,'고객명·코드·전화번호·주소 검색')}
      <div class="field"><label>고객상태</label><select id="customerListStatusFilter"><option value="all" ${d.status==='all'?'selected':''}>삭제 제외 전체</option><option value="active" ${d.status==='active'?'selected':''}>거래중</option><option value="dormant" ${d.status==='dormant'?'selected':''}>휴면</option><option value="reactivated" ${d.status==='reactivated'?'selected':''}>재유치</option><option value="deleted" ${d.status==='deleted'?'selected':''}>삭제</option></select></div>
      ${customerPeriodFilterHtml()}
      <button data-action="applyCustomerFilter" class="primary">조회</button><button data-action="resetCustomerFilter4">초기화</button>
    </div>
    <div class="summary-line customer-list-summary"><span>조회 고객 <strong>${list.length}명</strong></span><span>선택 영업기간 <strong>${selectedPeriods.size}개</strong></span></div>
    <div class="table-wrap customer-table-wrap"><table class="table customer-list-table"><thead><tr><th>고객명/상태</th><th>고객코드</th><th>전화번호</th><th>주소</th><th>등록일</th><th>등록 영업기간</th><th>참여 영업기간</th><th>고객메모</th><th>관리</th></tr></thead><tbody>
      ${list.length?list.map(c=>`<tr><td><button class="customer-link" data-action="customerDetail" data-id="${c.id}">${esc(c.name)}</button><div class="status-inline">${customerStatusBadge(c.status)}${c.status==='dormant'&&c.dormantDate?`<span class="muted">${dateLabel(c.dormantDate)}</span>`:''}${c.status==='reactivated'&&c.reactivationDate?`<span class="muted">${dateLabel(c.reactivationDate)}</span>`:''}</div></td><td>${esc(c.code||'-')}</td><td>${esc(c.phone||'-')}</td><td>${esc(c.address||'-')}</td><td>${dateLabel(c.registrationDate)}</td><td>${esc(periodName(c.registrationPeriodId))}</td><td>${periodNamesForCustomer(c.id).map(x=>`<span class="filter-chip plain">${esc(x)}</span>`).join(' ')||'-'}</td><td>${esc(c.memo||'-')}</td><td>${customerManagementButtons(c)}</td></tr>`).join(''):'<tr><td colspan="9" class="empty">검색 결과가 없습니다.</td></tr>'}
    </tbody></table></div>`;
  bindSearchField('customerListFilter',()=>customersInPeriods(selectedCustomerPeriodIds()),c=>c.name,c=>`${c.code||'코드없음'} · ${c.phone||'전화없음'} · ${c.address||'주소없음'} · ${customerStatusLabel(c.status)}`,c=>{d.selectedId=c.id;d.query=c.name;renderCustomers();});
  const inp=$('#customerListFilterSearch');if(inp){const old=inp.oninput;inp.oninput=e=>{d.query=e.target.value;d.selectedId='';if(old)old(e);};}
  const allBox=$('#customerPeriodAll');if(allBox)allBox.onchange=e=>{d.periodIds=e.target.checked?new Set(state.periods.map(p=>p.id)):new Set([activePeriodId()]);d.selectedId='';renderCustomers();};
  $$('.customer-period-filter').forEach(ch=>ch.onchange=()=>{const set=new Set($$('.customer-period-filter:checked').map(x=>x.value));if(!set.size){ch.checked=true;toast('영업기간을 한 개 이상 선택해 주세요.');return;}d.periodIds=set;d.selectedId='';renderCustomers();});
 addExcelButton('customersView',()=>downloadXlsx('고객목록',[{name:'고객목록',headers:['고객명','고객코드','전화번호','주소','등록일','등록 영업기간','참여 영업기간','상태','고객메모'],rows:list.map(c=>[c.name,String(c.code||''),String(c.phone||''),c.address||'',c.registrationDate||'',periodName(c.registrationPeriodId),periodNamesForCustomer(c.id).join(', '),customerStatusLabel(c.status),c.memo||''])}]));
}
function renderCustomers(){
  captureCustomerFilters();
  if((ui3.customer.viewMode||'receivables')==='directory')renderCustomerDirectoryView();
  else renderReceivablesCustomerView();
}

function editCustomerModal(id){
  const c=customer(id);if(!c)return;
  openModal('고객정보 수정',`<div class="form-grid"><div class="field"><label>고객명 *</label><input id="eCustomerName" value="${esc(c.name)}"></div><div class="field"><label>고객코드</label><input id="eCustomerCode" value="${esc(c.code||'')}"></div><div class="field"><label>전화번호</label><input id="eCustomerPhone" value="${esc(c.phone||'')}"></div><div class="field"><label>고객주소</label><input id="eCustomerAddress" value="${esc(c.address||'')}"></div><div class="field"><label>고객 등록일</label><input id="eCustomerReg" type="date" value="${c.registrationDate||today()}"></div><div class="field"><label>등록 영업기간</label><input id="eCustomerPeriod" readonly value="${esc(periodName(c.registrationPeriodId))}"></div><div class="field"><label>거래상태 *</label><select id="eCustomerStatus"><option value="active" ${c.status==='active'?'selected':''}>거래중</option><option value="dormant" ${c.status==='dormant'?'selected':''}>휴면</option><option value="reactivated" ${c.status==='reactivated'?'selected':''}>재유치</option></select></div><div class="field" id="eDormantDateField"><label>휴면일</label><input id="eDormantDate" type="date" value="${c.dormantDate||''}"></div><div class="field" id="eReactivationDateField"><label>재유치일</label><input id="eReactivationDate" type="date" value="${c.reactivationDate||''}"></div><div class="field full"><label>고객메모</label><textarea id="eCustomerMemo">${esc(c.memo||'')}</textarea></div><div class="field full"><label>상태변경 이력</label><div class="history-list compact-history">${customerStatusHistoryHtml(c)}</div></div></div>`,{saveText:'수정 저장',onSave:()=>{
    const name=$('#eCustomerName').value.trim(),reg=$('#eCustomerReg').value,status=$('#eCustomerStatus').value,dormantDate=$('#eDormantDate').value,reactivationDate=$('#eReactivationDate').value;
    if(!name||!reg)return toast('고객명과 등록일을 입력해 주세요.');
    if(status==='dormant'&&!dormantDate)return toast('휴면일을 입력해 주세요.');
    if(status==='reactivated'&&!reactivationDate)return toast('재유치일을 입력해 주세요.');
    const oldStatus=c.status,p=periodForDate(reg);
    Object.assign(c,{name,code:$('#eCustomerCode').value.trim(),phone:formatCustomerPhone($('#eCustomerPhone').value),address:$('#eCustomerAddress').value.trim(),memo:$('#eCustomerMemo').value.trim(),registrationDate:reg,registrationPeriodId:p?.id||c.registrationPeriodId,status,dormantDate,reactivationDate});
    if(oldStatus!==status){const d=status==='dormant'?dormantDate:status==='reactivated'?reactivationDate:today();c.statusHistory=c.statusHistory||[];c.statusHistory.push({id:uid('csh'),status,date:d,label:customerStatusLabel(status),memo:'고객정보 수정에서 상태 변경',createdAt:new Date().toISOString()});}
    saveState();closeModal();renderAll();toast('고객정보를 수정했습니다.');
  }});
  const updatePeriod=()=>{$('#eCustomerPeriod').value=periodForDate($('#eCustomerReg').value)?.name||'해당 기간 없음';};
  const updateStatusFields=()=>{const s=$('#eCustomerStatus').value;$('#eDormantDateField').classList.toggle('field-disabled',s!=='dormant');$('#eReactivationDateField').classList.toggle('field-disabled',s!=='reactivated');$('#eDormantDate').disabled=s!=='dormant';$('#eReactivationDate').disabled=s!=='reactivated';};
  $('#eCustomerReg').onchange=updatePeriod;$('#eCustomerStatus').onchange=updateStatusFields;updateStatusFields();
}

function customerDeleteImpact(customerId){
  return {
    sales:state.sales.filter(x=>x.customerId===customerId).length,
    payments:state.payments.filter(x=>x.customerId===customerId).length,
    returns:state.returns.filter(x=>x.customerId===customerId).length,
    plans:state.paymentPlans.filter(x=>x.customerId===customerId).length,
    notes:state.notes.filter(x=>x.customerId===customerId).length,
    periods:state.periodCustomers.filter(x=>x.customerId===customerId).length
  };
}
function productDeleteImpact(productId){
  const saleIds=new Set(state.sales.filter(x=>x.productId===productId).map(x=>x.id));
  let allocatedAmount=0,paymentCount=0;
  state.payments.forEach(p=>{
    const amount=(p.allocations||[]).filter(a=>saleIds.has(a.saleId)).reduce((sum,a)=>sum+num(a.amount),0);
    if(amount>0){allocatedAmount+=amount;paymentCount++;}
  });
  return {
    saleIds,
    sales:saleIds.size,
    returns:state.returns.filter(x=>saleIds.has(x.saleId)).length,
    paymentPlans:state.paymentPlans.filter(x=>x.targetSaleId&&saleIds.has(x.targetSaleId)).length,
    paymentCount,
    allocatedAmount
  };
}
function setDeleteModeUI(prefix){
  const hard=$(`input[name="${prefix}DeleteMode"]:checked`)?.value==='purge';
  const warning=$(`#${prefix}HardDeleteWarning`);
  if(warning)warning.hidden=!hard;
}
function customerDeleteModal(id){
  const c=customer(id);if(!c)return;
  const impact=customerDeleteImpact(id);
  openModal(`${esc(c.name)} · 고객 삭제`,`
    <div class="help">삭제 방법을 선택해 주세요. <strong>기존 데이터 유지</strong>는 고객만 삭제 상태로 바꾸며 나중에 복구할 수 있습니다.</div>
    <div class="form-grid" style="margin-top:12px">
      <div class="field"><label>삭제 처리일 *</label><input id="fCustomerDeleteDate" type="date" value="${today()}"></div>
      <div class="field full"><label>삭제 방법 *</label><div class="check-list">
        <label class="check-row"><span><strong>기존 거래데이터 유지</strong><span class="muted"> · 고객만 삭제 상태로 변경 · 판매·수금·반품·예정·메모 유지 · 복구 가능</span></span><input type="radio" name="customerDeleteMode" value="keep" checked></label>
        <label class="check-row"><span><strong>기존 데이터까지 모두 삭제</strong><span class="muted"> · 판매 ${impact.sales}건 · 수금 ${impact.payments}건 · 반품 ${impact.returns}건 · 수금예정 ${impact.plans}건 · 메모 ${impact.notes}건 · 복구 불가</span></span><input type="radio" name="customerDeleteMode" value="purge"></label>
      </div></div>
      <div id="customerHardDeleteWarning" class="field full danger-box" hidden><strong>영구 삭제 주의</strong><br>이 고객의 고객정보와 모든 관련 자료를 완전히 삭제합니다. 삭제 후 복구할 수 없습니다.<label class="check-row" style="margin-top:10px"><span>영구 삭제 내용을 확인했습니다.</span><input id="confirmCustomerHardDelete" type="checkbox"></label></div>
      <div class="field full"><label>사유/메모</label><textarea id="fCustomerDeleteMemo"></textarea></div>
    </div>`,{saveText:'삭제 처리',onSave:()=>{
      const date=$('#fCustomerDeleteDate').value,mode=$('input[name="customerDeleteMode"]:checked')?.value||'keep',memo=$('#fCustomerDeleteMemo').value.trim();
      if(!date)return toast('삭제 처리일을 입력해 주세요.');
      if(mode==='purge'&&!$('#confirmCustomerHardDelete').checked)return toast('영구 삭제 확인에 체크해 주세요.');
      if(mode==='keep'){
        c.status='deleted';c.statusHistory=c.statusHistory||[];c.statusHistory.push({id:uid('csh'),status:'deleted',date,label:'삭제 · 기존 데이터 유지',memo,deleteMode:'keep',createdAt:new Date().toISOString()});
        state.deletionHistory=state.deletionHistory||[];state.deletionHistory.push({id:uid('del'),entityType:'customer',entityId:c.id,name:c.name,date,mode:'keep',memo,impact,createdAt:new Date().toISOString()});
        saveState();closeModal();renderAll();toast('고객은 삭제 상태로 변경하고 기존 데이터는 유지했습니다.');return;
      }
      const name=c.name;
      state.deletionHistory=state.deletionHistory||[];state.deletionHistory.push({id:uid('del'),entityType:'customer',entityId:c.id,name,date,mode:'purge',memo,impact,createdAt:new Date().toISOString()});
      state.sales=state.sales.filter(x=>x.customerId!==id);
      state.payments=state.payments.filter(x=>x.customerId!==id);
      state.returns=state.returns.filter(x=>x.customerId!==id);
      state.paymentPlans=state.paymentPlans.filter(x=>x.customerId!==id);
      state.notes=state.notes.filter(x=>x.customerId!==id);
      state.periodCustomers=state.periodCustomers.filter(x=>x.customerId!==id);
      state.customers=state.customers.filter(x=>x.id!==id);
      if(ui3.customer.selectedId===id)ui3.customer.selectedId='';
      if(ui3.customer.directory.selectedId===id)ui3.customer.directory.selectedId='';
      if(ui3.note.customerId===id)ui3.note.customerId='';
      if(ui3.stats.customerIds instanceof Set)ui3.stats.customerIds.delete(id);
      saveState();closeModal();renderAll();toast(`${name} 고객과 관련 데이터를 모두 삭제했습니다.`);
    }});
  $$('input[name="customerDeleteMode"]').forEach(x=>x.onchange=()=>setDeleteModeUI('customer'));
  setDeleteModeUI('customer');
}
function productDeleteModal(id){
  const p=product(id);if(!p)return;
  const impact=productDeleteImpact(id);
  openModal(`${esc(p.name)} · 상품 삭제`,`
    <div class="help">삭제 방법을 선택해 주세요. <strong>기존 데이터 유지</strong>를 선택하면 과거 판매·반품·수금 배정자료는 그대로 남고 상품만 삭제 상태가 됩니다.</div>
    <div class="form-grid" style="margin-top:12px">
      <div class="field"><label>삭제 처리일 *</label><input id="fProductDeleteDate" type="date" value="${today()}"></div>
      <div class="field full"><label>삭제 방법 *</label><div class="check-list">
        <label class="check-row"><span><strong>기존 거래데이터 유지</strong><span class="muted"> · 상품만 삭제 상태로 변경 · 과거 판매·반품·수금자료 유지 · 복구 가능</span></span><input type="radio" name="productDeleteMode" value="keep" checked></label>
        <label class="check-row"><span><strong>기존 데이터까지 모두 삭제</strong><span class="muted"> · 판매 ${impact.sales}건 · 반품 ${impact.returns}건 · 특정 수금예정 ${impact.paymentPlans}건 · 연결 수금 ${impact.paymentCount}건 중 ${money(impact.allocatedAmount)} 조정 · 복구 불가</span></span><input type="radio" name="productDeleteMode" value="purge"></label>
      </div></div>
      <div id="productHardDeleteWarning" class="field full danger-box" hidden><strong>영구 삭제 주의</strong><br>상품과 연결된 판매·반품자료를 삭제하고, 해당 판매건에 배정된 수금액은 각 수금내역에서 차감합니다. 다른 상품에 배정된 수금내역은 유지됩니다.<label class="check-row" style="margin-top:10px"><span>영구 삭제 내용을 확인했습니다.</span><input id="confirmProductHardDelete" type="checkbox"></label></div>
      <div class="field full"><label>사유/메모</label><textarea id="fProductDeleteMemo"></textarea></div>
    </div>`,{saveText:'삭제 처리',onSave:()=>{
      const date=$('#fProductDeleteDate').value,mode=$('input[name="productDeleteMode"]:checked')?.value||'keep',memo=$('#fProductDeleteMemo').value.trim();
      if(!date)return toast('삭제 처리일을 입력해 주세요.');
      if(mode==='purge'&&!$('#confirmProductHardDelete').checked)return toast('영구 삭제 확인에 체크해 주세요.');
      if(mode==='keep'){
        p.status='deleted';p.active=false;p.statusHistory=p.statusHistory||[];p.statusHistory.push({id:uid('psh'),status:'deleted',date,label:'삭제 · 기존 데이터 유지',memo,deleteMode:'keep',createdAt:new Date().toISOString()});
        state.deletionHistory=state.deletionHistory||[];state.deletionHistory.push({id:uid('del'),entityType:'product',entityId:p.id,name:p.name,date,mode:'keep',memo,impact:{sales:impact.sales,returns:impact.returns,paymentPlans:impact.paymentPlans,paymentCount:impact.paymentCount,allocatedAmount:impact.allocatedAmount},createdAt:new Date().toISOString()});
        saveState();closeModal();renderAll();toast('상품은 삭제 상태로 변경하고 기존 데이터는 유지했습니다.');return;
      }
      const name=p.name,saleIds=impact.saleIds;
      state.deletionHistory=state.deletionHistory||[];state.deletionHistory.push({id:uid('del'),entityType:'product',entityId:p.id,name,date,mode:'purge',memo,impact:{sales:impact.sales,returns:impact.returns,paymentPlans:impact.paymentPlans,paymentCount:impact.paymentCount,allocatedAmount:impact.allocatedAmount},createdAt:new Date().toISOString()});
      state.returns=state.returns.filter(x=>!saleIds.has(x.saleId));
      state.paymentPlans=state.paymentPlans.filter(x=>!x.targetSaleId||!saleIds.has(x.targetSaleId));
      state.payments=state.payments.map(pay=>{
        const removed=(pay.allocations||[]).filter(a=>saleIds.has(a.saleId)).reduce((sum,a)=>sum+num(a.amount),0);
        if(!removed)return pay;
        return {...pay,amount:Math.max(0,num(pay.amount)-removed),allocations:(pay.allocations||[]).filter(a=>!saleIds.has(a.saleId)),memo:`${pay.memo||''}${pay.memo?' · ':''}${name} 삭제로 배정수금 ${money(removed)} 차감`};
      }).filter(pay=>num(pay.amount)>0||(pay.allocations||[]).length>0);
      state.sales=state.sales.filter(x=>x.productId!==id);
      state.products=state.products.filter(x=>x.id!==id);
      if(ui3.product.selectedId===id)ui3.product.selectedId='';
      if(ui3.stats.productIds instanceof Set)ui3.stats.productIds.delete(id);
      saveState();closeModal();renderAll();toast(`${name} 상품과 관련 데이터를 모두 삭제했습니다.`);
    }});
  $$('input[name="productDeleteMode"]').forEach(x=>x.onchange=()=>setDeleteModeUI('product'));
  setDeleteModeUI('product');
}

function customerStatusModal(id,status){
  const c=customer(id);if(!c)return;
  if(status==='deleted'){customerDeleteModal(id);return;}
  const label=status==='active'&&c.status==='deleted'?'복구':status==='dormant'?'휴면':status==='reactivated'?'재유치':'거래중';
  openModal(`${esc(c.name)} · ${label}`,`<div class="form-grid"><div class="field"><label>${label} 처리일 *</label><input id="fCustomerStatusDate" type="date" value="${today()}"></div><div class="field full"><label>사유/메모</label><textarea id="fCustomerStatusMemo"></textarea></div></div>`,{saveText:`${label} 처리`,onSave:()=>{const date=$('#fCustomerStatusDate').value;if(!date)return toast('처리일을 입력해 주세요.');c.status=status;if(status==='dormant')c.dormantDate=date;if(status==='reactivated')c.reactivationDate=date;c.statusHistory=c.statusHistory||[];c.statusHistory.push({id:uid('csh'),status,date,label,memo:$('#fCustomerStatusMemo').value.trim(),createdAt:new Date().toISOString()});saveState();closeModal();renderAll();toast(`${label} 처리했습니다.`);}});
}

function productHistoryHtml(p){
  const rows=(p.statusHistory||[]).slice().sort((a,b)=>(b.date||'').localeCompare(a.date||''));
  return rows.length?`<div class="history-list">${rows.map(h=>`<div><strong>${dateLabel(h.date)}</strong> · ${esc(h.label||productStatusLabel(h.status))}${h.memo?` · ${esc(h.memo)}`:''}</div>`).join('')}</div>`:'<div class="muted">판매중지·판매재개 이력이 없습니다.</div>';
}
function productDetailModal(id){
  const p=product(id);if(!p)return;
  openModal(`${esc(p.name)} 상품정보`,`<div class="customer-info"><div><span>상품코드</span><strong>${esc(p.code||'-')}</strong></div><div><span>상품가격</span><strong>${money(p.price||0)}</strong></div><div><span>현재상태</span><strong>${productStatusLabel(p.status)}</strong></div><div class="full"><span>상품메모</span><strong>${esc(p.memo||'-')}</strong></div></div><div class="section-head"><h3>판매중지·판매재개 내역</h3></div><div class="card">${productHistoryHtml(p)}</div>`,{wide:true});
}
function renderProducts(){
  if($('#productFilterSearch')){ui3.product.query=$('#productFilterSearch').value.trim();ui3.product.selectedId=$('#productFilter').value||'';ui3.product.status=$('#productStatusFilter').value||'all';}
  let list=state.products.slice();
  if(ui3.product.status!=='all')list=list.filter(p=>p.status===ui3.product.status);else list=list.filter(p=>p.status!=='deleted');
  const q=norm(ui3.product.query);if(ui3.product.selectedId)list=list.filter(p=>p.id===ui3.product.selectedId);else if(q)list=list.filter(p=>norm(`${p.name}${p.code}${p.memo}`).includes(q));
  list.sort((a,b)=>a.name.localeCompare(b.name,'ko'));
  $('#productsView').innerHTML=`<div class="section-head"><div><h2>상품</h2><div class="muted">상품명을 누르면 판매중지·판매재개 이력을 확인할 수 있습니다.</div></div><button class="primary" data-action="addProduct">＋ 상품 등록</button></div><div class="card toolbar">${productSearchField('productFilter',ui3.product.selectedId,'상품 검색')}<div class="field"><label>상품상태</label><select id="productStatusFilter"><option value="all" ${ui3.product.status==='all'?'selected':''}>삭제 제외 전체</option><option value="active" ${ui3.product.status==='active'?'selected':''}>판매중</option><option value="stopped" ${ui3.product.status==='stopped'?'selected':''}>판매중지</option><option value="deleted" ${ui3.product.status==='deleted'?'selected':''}>삭제</option></select></div><button class="primary" data-action="applyProductFilter">조회</button><button data-action="resetProductFilter">초기화</button></div><div class="table-wrap" style="margin-top:12px"><table class="table"><thead><tr><th>상품명</th><th>코드</th><th class="align-right">가격</th><th>메모</th><th>상태/최근변경</th><th>관리</th></tr></thead><tbody>${list.length?list.map(p=>{const hist=latestHistory(p.statusHistory);return `<tr><td><button class="product-link" data-action="productDetail" data-id="${p.id}">${esc(p.name)}</button></td><td>${esc(p.code||'-')}</td><td class="align-right">${money(p.price||0)}</td><td>${esc(p.memo||'-')}</td><td><span class="badge ${p.status==='active'?'completed':p.status==='stopped'?'late':'cancelled'}">${productStatusLabel(p.status)}</span>${hist?`<div class="muted">${dateLabel(hist.date)} · ${esc(hist.label||productStatusLabel(hist.status))}</div>`:''}</td><td><div class="actions"><button class="small" data-action="editProduct" data-id="${p.id}">수정</button>${p.status==='active'?`<button class="small" data-action="productStatus" data-status="stopped" data-id="${p.id}">판매중지</button>`:`<button class="small" data-action="productStatus" data-status="active" data-id="${p.id}">${p.status==='deleted'?'복구':'판매재개'}</button>`}${p.status!=='deleted'?`<button class="small" data-action="productStatus" data-status="deleted" data-id="${p.id}">삭제</button>`:''}</div></td></tr>`}).join(''):'<tr><td colspan="6" class="empty">상품이 없습니다.</td></tr>'}</tbody></table></div>`;
  bindSearchField('productFilter',()=>state.products,p=>p.name,p=>`${p.code||'코드없음'} · ${money(p.price||0)} · ${productStatusLabel(p.status)}`,p=>{ui3.product.selectedId=p.id;ui3.product.query=p.name;renderProducts();});
  const inp=$('#productFilterSearch');if(inp){const old=inp.oninput;inp.oninput=e=>{ui3.product.query=e.target.value;ui3.product.selectedId='';if(old)old(e);};}
 addExcelButton('productsView',()=>downloadXlsx('상품목록',[{name:'상품목록',headers:['상품명','상품코드','가격','메모','상태','최근 변경일'],rows:list.map(p=>[p.name,String(p.code||''),num(p.price),p.memo||'',productStatusLabel(p.status),latestHistory(p.statusHistory)?.date||''])}]));
}

function eligibleReturnProducts(customerId){
  const map=new Map();
  customerSales(customerId,activePeriodId()).filter(s=>Math.max(0,num(s.amount)-completedReturnsForSale(s.id)-scheduledReturnsForSale(s.id))>0).forEach(s=>{const key=s.productId||`name:${s.productName}`;if(!map.has(key)){const p=product(s.productId);map.set(key,{id:key,name:s.productName||p?.name||'상품',code:p?.code||'',price:p?.price||0});}});
  return [...map.values()].sort((a,b)=>a.name.localeCompare(b.name,'ko'));
}
function drawReturnSaleListV4(){
  const cid=$('#fReturnPickCustomer')?.value||'',selected=$('#fReturnProduct')?.value||'',q=norm($('#fReturnProductSearch')?.value||'');
  let sales=customerSales(cid,activePeriodId()).filter(s=>Math.max(0,num(s.amount)-completedReturnsForSale(s.id)-scheduledReturnsForSale(s.id))>0);
  if(selected)sales=sales.filter(s=>(s.productId||`name:${s.productName}`)===selected);else if(q)sales=sales.filter(s=>norm(`${s.productName}${product(s.productId)?.code||''}`).includes(q));
  sales.sort((a,b)=>a.date.localeCompare(b.date));
  const box=$('#fReturnSaleList');if(!box)return;
  box.innerHTML=sales.length?sales.map(s=>`<label class="check-row return-sale-row"><span><strong>${esc(s.productName)}</strong><span class="muted"> · 판매일 ${dateLabel(s.date)} · 판매 ${money(s.amount)} · 반품 가능 ${money(Math.max(0,num(s.amount)-completedReturnsForSale(s.id)-scheduledReturnsForSale(s.id)))}</span></span><input type="radio" name="returnSaleChoice" value="${s.id}"></label>`).join(''):'<div class="empty">선택한 고객·상품의 반품 가능한 판매건이 없습니다.</div>';
}
function returnPickerModal(mode='scheduled',customerId=''){
  const productField=productSearchField('fReturnProduct','','판매상품 *').replace('class="field search-field"','class="field search-field full"');
  openModal(mode==='completed'?'반품 입력':'반품예정 입력',`<div class="form-grid">${customerSearchField('fReturnPickCustomer',customerId)}${productField}<div class="field full"><label>반품할 판매건 *</label><div id="fReturnSaleList" class="check-list"></div></div></div>`,{saveText:'선택',onSave:()=>{const saleId=$('input[name="returnSaleChoice"]:checked')?.value;if(!saleId)return toast('반품할 판매건을 선택해 주세요.');closeModal();returnModal(saleId,null,mode);}});
  const resetProduct=()=>{$('#fReturnProduct').value='';$('#fReturnProductSearch').value='';drawReturnSaleListV4();};
  bindCustomerSearch('fReturnPickCustomer',resetProduct);
  bindSearchField('fReturnProduct',()=>eligibleReturnProducts($('#fReturnPickCustomer').value),p=>p.name,p=>`${p.code||'코드없음'} · 반품 가능한 판매상품`,()=>drawReturnSaleListV4());
  const input=$('#fReturnProductSearch');if(input){const oldInput=input.oninput;input.oninput=e=>{if(oldInput)oldInput(e);drawReturnSaleListV4();};}
  drawReturnSaleListV4();
}

function filteredCustomerEvents(customerId,types=customerDetailContext.types,from=customerDetailContext.from||'',to=customerDetailContext.to||''){
  return customerEvents(customerId).filter(e=>types.has(e.type)&&(!from||e.date>=from)&&(!to||e.date<=to));
}
function customerDetailModal(customerId,keepContext=false){
  const c=customer(customerId);if(!c)return;
  if(!keepContext||customerDetailContext.customerId!==customerId)customerDetailContext={customerId,types:new Set(['sale','payment','return']),from:'',to:''};
  if(!(customerDetailContext.types instanceof Set))customerDetailContext.types=new Set(['sale','payment','return']);
  const types=customerDetailContext.types,events=filteredCustomerEvents(customerId),summary=customerDetailSummary(events),balance=customerBalance(c.id),oldest=oldestUnpaid(c.id),notes=state.notes.filter(x=>x.customerId===c.id).sort((a,b)=>b.date.localeCompare(a.date));
  const allChecked=types.size===3;
  openModal(`${esc(c.name)} 거래내역`,`<div class="customer-hero"><div class="mini-card"><div class="label">고객</div><div class="value">${esc(c.name)}</div><div class="muted">${esc(c.code||'-')} · ${esc(c.phone||'-')}</div></div><div class="mini-card"><div class="label">누적잔액</div><div class="value ${balance<0?'negative':''}">${money(balance)}</div></div><div class="mini-card"><div class="label">가장 오래된 미수</div><div class="value">${oldest?dateLabel(oldest.date):'-'}</div></div><div class="mini-card"><div class="label">미수 경과</div><div class="value">${oldest?`${daysBetween(oldest.date)}일`:'-'}</div></div></div>
    <div class="customer-info"><div><span>주소</span><strong>${esc(c.address||'-')}</strong></div><div><span>고객 등록일</span><strong>${dateLabel(c.registrationDate)}</strong></div><div><span>등록 영업기간</span><strong>${esc(periodName(c.registrationPeriodId))}</strong></div><div><span>상태</span><strong>${customerStatusLabel(c.status)}</strong></div><div class="full"><span>고객메모</span><strong>${esc(c.memo||'-')}</strong></div></div>
    <div class="actions detail-main-actions"><button class="primary" data-action="transactionForCustomer" data-id="${c.id}">＋ 거래 입력</button><button data-action="noteForCustomer" data-id="${c.id}">＋ 메모</button><button data-action="editCustomer" data-id="${c.id}">고객정보 수정</button></div>
    <div class="section-head"><h3>거래 조회조건</h3><div class="actions"><button class="small" data-action="exportCustomerExcel" data-id="${c.id}">엑셀 다운로드</button><button class="small" data-action="exportCustomerImage" data-id="${c.id}">이미지 다운로드</button></div></div>
    <div class="card detail-filter-card"><div class="form-grid detail-date-grid"><div class="field"><label>조회 시작일</label><input id="detailDateFrom" type="date" value="${customerDetailContext.from||''}"></div><div class="field"><label>조회 종료일</label><input id="detailDateTo" type="date" value="${customerDetailContext.to||''}"></div><div class="field detail-date-reset"><button id="detailDateReset" type="button">전체기간</button></div><div class="field full"><label>거래유형 · 중복 선택</label><div class="filter-checks"><label><input id="detailFilterAll" type="checkbox" ${allChecked?'checked':''}> 전체</label><label><input class="detail-type" type="checkbox" value="sale" ${types.has('sale')?'checked':''}> 판매만</label><label><input class="detail-type" type="checkbox" value="payment" ${types.has('payment')?'checked':''}> 수금만</label><label><input class="detail-type" type="checkbox" value="return" ${types.has('return')?'checked':''}> 반품만</label></div></div></div><div class="detail-summary"><span>선택한 필터 <strong>${summary.count}건</strong></span><span>확정금액 합계 <strong>${money(summary.actualAmount)}</strong></span><span>예정 <strong>${summary.scheduledCount}건 · ${money(summary.scheduledAmount)}</strong></span></div></div>
    <div class="section-head"><h3>선택한 거래내역</h3><span class="muted">기본은 전체이며 기간과 거래유형을 함께 적용할 수 있습니다.</span></div><div class="timeline">${events.length?events.map(e=>renderTimeline({kind:e.kind,obj:e.obj})).join(''):'<div class="empty">선택한 조회조건에 해당하는 거래가 없습니다.</div>'}</div>
    <div class="section-head"><h3>고객 메모</h3><span class="muted">${notes.length}건</span></div><div class="card compact-card">${notes.length?`<div class="list">${notes.map(n=>`<div class="list-item"><div class="main"><div class="title"><span class="badge note">${esc(n.type)}</span> ${n.done?'<span class="badge completed">완료</span>':n.dueDate?statusBadge(n):''}</div><div class="sub">입력 ${dateLabel(n.date)}${n.dueDate?` · ${n.done?'완료':'예정'} ${dateLabel(n.dueDate)}`:''} · ${esc(n.content)}</div></div><button class="small" data-action="editNote" data-id="${n.id}">수정</button></div>`).join('')}</div>`:'<div class="empty">등록된 메모가 없습니다.</div>'}</div>
    <div class="section-head"><h3>고객 상태이력</h3></div><div class="card">${customerStatusHistoryHtml(c)}</div>`,{wide:true});
  $('#detailFilterAll').onchange=e=>{customerDetailContext.types=e.target.checked?new Set(['sale','payment','return']):new Set();customerDetailModal(customerId,true);};
  $$('.detail-type').forEach(ch=>ch.onchange=()=>{customerDetailContext.types=new Set($$('.detail-type:checked').map(x=>x.value));customerDetailModal(customerId,true);});
  const applyDates=()=>{const from=$('#detailDateFrom').value,to=$('#detailDateTo').value;if(from&&to&&from>to){toast('조회 시작일은 종료일보다 늦을 수 없습니다.');return;}customerDetailContext.from=from;customerDetailContext.to=to;customerDetailModal(customerId,true);};
  $('#detailDateFrom').onchange=applyDates;$('#detailDateTo').onchange=applyDates;$('#detailDateReset').onclick=()=>{customerDetailContext.from='';customerDetailContext.to='';customerDetailModal(customerId,true);};
}

$('#globalPeriod').addEventListener('change',e=>{state.selectedPeriodId=e.target.value;ui3.customer.directory.periodIds=new Set([e.target.value]);ui3.customer.selectedId='';ui3.customer.directory.selectedId='';saveState();renderAll();});
$('.tabs').addEventListener('click',e=>{const b=e.target.closest('[data-view]');if(b)showView(b.dataset.view);});
document.addEventListener('change',e=>{if(e.target.id==='importFile')handleImportFile(e.target.files[0]);if(e.target.id==='backupFile'&&e.target.files[0])importBackup(e.target.files[0]);});
document.addEventListener('click',e=>{
  const view=e.target.closest('[data-view-link]');if(view){showView(view.dataset.viewLink);return;}
  const b=e.target.closest('[data-action]');if(!b)return;const a=b.dataset.action,id=b.dataset.id,kind=b.dataset.kind;
  const map={closeModal:closeModal,addCustomer:addCustomerModal,addProduct:addProductModal,addPeriod:addPeriodModal,addNote:()=>noteModal(),showDue:showDueModal,applyCustomerFilter:renderCustomers,applyNoteFilter:renderNotes,applyStats:renderStats,exportBackup,clearSample,applyImport,cancelImport:()=>{importContext=null;renderImports();},chooseBackup:()=>$('#backupFile').click()};
  if(map[a]){map[a]();return;}
  if(a==='customerDetail')customerDetailModal(id); if(a==='unpaidWindowDetails')showUnpaidWindowDetails(id);
  if(a==='transactionForCustomer')transactionMenuModal(id); if(a==='transactionSale'){closeModal();saleModal(id);} if(a==='transactionPayment'){closeModal();paymentModal(id);} if(a==='transactionPaymentPlan'){closeModal();paymentPlanModal(id);} if(a==='transactionReturn'){closeModal();returnPickerModal('completed',id);} if(a==='transactionReturnPlan'){closeModal();returnPickerModal('scheduled',id);}
  if(a==='saleForCustomer'){closeModal();saleModal(id);} if(a==='paymentForCustomer'){closeModal();paymentModal(id);} if(a==='planForCustomer'){closeModal();paymentPlanModal(id);} if(a==='noteForCustomer'){closeModal();noteModal(id);}
  if(a==='returnForSale'){closeModal();returnModal(id);} if(a==='completeDue'){closeModal();completeDue(kind,id);} if(a==='editDue'){closeModal();editDue(kind,id);} if(a==='editNote'){const n=state.notes.find(x=>x.id===id);if(n)noteModal(n.customerId,n);}
  if(a==='toggleNote'){const n=state.notes.find(x=>x.id===id);if(n){n.done=!n.done;n.status=n.done?'completed':(n.dueDate?'scheduled':'open');n.completionDate=n.done?today():'';saveState();renderAll();}}
  if(a==='deleteNote'){if(confirm('메모를 삭제할까요?')){state.notes=state.notes.filter(x=>x.id!==id);saveState();renderAll();}}
  if(a==='editPeriod'){editPeriodModal(id);return;} if(a==='selectPeriod'){state.selectedPeriodId=id;saveState();renderAll();showView('dashboard',false);} if(a==='closePeriod'){const p=state.periods.find(x=>x.id===id);if(p&&confirm('이 영업기간을 종료할까요?')){p.status='closed';p.endDate=p.endDate||today();saveState();renderAll();}}
});


document.addEventListener('click',e=>{
  const b=e.target.closest('[data-action]');if(!b)return;
  const a=b.dataset.action,id=b.dataset.id,status=b.dataset.status;
  if(a==='productDetail'){productDetailModal(id);return;}
  if(a==='setCustomerView'){captureCustomerFilters();ui3.customer.viewMode=b.dataset.mode||'receivables';renderCustomers();return;}
  if(a==='resetCustomerFilter4'){ui3.customer.directory={query:'',selectedId:'',status:'all',periodIds:new Set([activePeriodId()])};renderCustomers();return;}
  if(a==='showCompletedToday'){showCompletedTodayModal();return;}
  if(a==='editCustomer'){editCustomerModal(id);return;}
  if(a==='customerStatus'){customerStatusModal(id,status);return;}
  if(a==='editProduct'){editProductModal(id);return;}
  if(a==='productStatus'){productStatusModal(id,status);return;}
  if(a==='applyProductFilter'){renderProducts();return;}
  if(a==='resetProductFilter'){ui3.product={query:'',selectedId:'',status:'all'};renderProducts();return;}
  if(a==='resetCustomerFilter'){Object.assign(ui3.customer,{query:'',selectedId:'',days:'',daysMode:'gte',sort:'oldest',status:'all'});renderCustomers();return;}
  if(a==='resetNoteFilter'){ui3.note={customerId:'',customerQuery:'',type:'',from:'',to:'',query:''};renderNotes();return;}
  if(a==='resetStatsFilters'){const p=state.periods.find(x=>x.id===activePeriodId());ui3.stats={from:p?.startDate||'',to:today(),groups:new Set(['product']),productIds:new Set(),customerIds:new Set(),noteTypes:new Set(['수금','판매','반품','기타']),transactionTypes:new Set(['sale','payment','return'])};renderStats();return;}
  if(a==='removeStatsProduct'){ui3.stats.productIds.delete(id);renderStats();return;}
  if(a==='removeStatsCustomer'){ui3.stats.customerIds.delete(id);renderStats();return;}
  if(a==='completeNote3'){completeDue('notePlan',id);return;}
  if(a==='reopenNote'){const n=state.notes.find(x=>x.id===id);if(n){n.done=false;n.status=n.dueDate?'scheduled':'open';n.completionDate='';saveState();renderAll();}return;}
  if(a==='exportCustomerExcel'){exportCustomerExcel(id);return;}
  if(a==='exportCustomerImage'){exportCustomerImage(id);return;}
});

$('#quickTransactionBtn').onclick=()=>transactionMenuModal();

if('serviceWorker' in navigator) window.addEventListener('load',()=>navigator.serviceWorker.register('./sw.js').catch(()=>{}));
let inventoryQuery='',inventoryViewMode='total',inventoryFrom='',inventoryTo='';
function inventoryData(){if(!Array.isArray(state.inventoryItems))state.inventoryItems=[];if(!Array.isArray(state.inventoryMoves))state.inventoryMoves=[];}
function inventoryRound(n){return Math.round((n+Number.EPSILON)*1000)/1000;}
function inventoryBalance(id){return inventoryRound(state.inventoryMoves.filter(m=>m.itemId===id).reduce((a,m)=>a+(m.type==='in'?Number(m.qty):-Number(m.qty)),0));}
function inventoryNumber(n){return Number(n).toLocaleString('ko-KR',{maximumFractionDigits:3});}
function inventoryDateRows(items,moves,from='',to=''){
 const groups=new Map(),ids=new Set(items.map(i=>i.id));
 for(const m of moves){if(!ids.has(m.itemId)||!m.date)continue;const key=m.itemId+'|'+m.date;let r=groups.get(key);if(!r){r={itemId:m.itemId,date:m.date,incoming:0,outgoing:0};groups.set(key,r);}
  const field=m.type==='in'?'incoming':'outgoing';r[field]=inventoryRound(r[field]+Number(m.qty));}
 const running=new Map();
 const rows=[...groups.values()].sort((a,b)=>a.date.localeCompare(b.date)||a.itemId.localeCompare(b.itemId));
 for(const r of rows){r.balance=inventoryRound((running.get(r.itemId)||0)+r.incoming-r.outgoing);running.set(r.itemId,r.balance);}
 return rows.filter(r=>(!from||r.date>=from)&&(!to||r.date<=to)).sort((a,b)=>b.date.localeCompare(a.date)||a.itemId.localeCompare(b.itemId));
}
function renderInventory(){
 inventoryData(); const root=$('#inventoryView'); if(!root)return;
 root.innerHTML=`<div class="section-head"><h2>재고 관리</h2><div class="actions"><button id="invAdd" class="small">＋ 품목</button><button id="invUpload" class="small">엑셀 업로드</button><button id="invMove" class="primary small">＋ 입·출고</button></div></div>
 <div class="card"><div class="inv-toolbar"><div class="inv-switch" role="group" aria-label="재고 보기"><button id="invTotalView" class="${inventoryViewMode==='total'?'active':''}" aria-pressed="${inventoryViewMode==='total'}">통합보기</button><button id="invDateView" class="${inventoryViewMode==='date'?'active':''}" aria-pressed="${inventoryViewMode==='date'}">날짜별 보기</button></div><div class="field inv-search"><label>품목 검색</label><input id="invSearch" placeholder="품목명·코드 검색" value="${esc(inventoryQuery)}"></div></div>
 ${inventoryViewMode==='date'?`<div class="inv-date-filter"><div class="field"><label>시작일</label><input type="date" id="invFrom" value="${esc(inventoryFrom)}"></div><div class="field"><label>종료일</label><input type="date" id="invTo" value="${esc(inventoryTo)}"></div><button id="invAllDates" class="small">전체기간</button></div>`:''}<div id="invRows" style="margin-top:12px"></div><div class="muted" style="margin-top:9px;font-size:12px">판매 거래와 별도로 관리합니다. ${inventoryViewMode==='date'?'일자 종료 재고는 조회 시작일 이전 내역도 포함합니다.':'입고 − 출고 = 현재 재고.'}</div></div>`;
 const draw=()=>{
  const items=state.inventoryItems.filter(i=>norm(i.name+' '+i.code).includes(norm(inventoryQuery))).sort((a,b)=>String(a.name).localeCompare(String(b.name),'ko')||String(a.code).localeCompare(String(b.code)));
  const itemCell=i=>`<button class="product-link inv-item-name" data-inv="history" data-id="${esc(i.id)}">${esc(i.name)}</button>${i.code?`<div class="muted inv-item-code">${esc(i.code)}</div>`:''}`;
  const actions=i=>`<div class="inv-action-group"><button class="small" data-inv="edit" data-id="${esc(i.id)}">수정</button><button class="small" data-inv="move" data-id="${esc(i.id)}">입·출고</button></div>`;
  if(inventoryViewMode==='total'){
   $('#invRows').innerHTML=items.length?`<div class="table-wrap"><table class="table inv-table"><colgroup><col style="width:36%"><col style="width:14%"><col style="width:14%"><col style="width:18%"><col style="width:18%"></colgroup><thead><tr><th>품목</th><th class="align-right">입고</th><th class="align-right">출고</th><th class="align-right">현재 재고</th><th>관리</th></tr></thead><tbody>${items.map(i=>{const moves=state.inventoryMoves.filter(m=>m.itemId===i.id),total=t=>inventoryRound(moves.filter(m=>m.type===t).reduce((a,m)=>a+Number(m.qty),0)),b=inventoryBalance(i.id);return `<tr><td>${itemCell(i)}</td><td class="align-right">${inventoryNumber(total('in'))}</td><td class="align-right">${inventoryNumber(total('out'))}</td><td class="align-right ${b<0?'negative':''}"><strong>${inventoryNumber(b)}</strong> <span class="muted">${esc(i.unit||'개')}</span></td><td>${actions(i)}</td></tr>`;}).join('')}</tbody></table></div>`:'<div class="empty">등록된 품목이 없습니다.</div>';
  }else{
   if(inventoryFrom&&inventoryTo&&inventoryFrom>inventoryTo){$('#invRows').innerHTML='<div class="danger-box">시작일은 종료일보다 늦을 수 없습니다.</div>';return;}
   const rows=inventoryDateRows(items,state.inventoryMoves,inventoryFrom,inventoryTo),map=new Map(items.map(i=>[i.id,i]));
   rows.sort((a,b)=>b.date.localeCompare(a.date)||map.get(a.itemId).name.localeCompare(map.get(b.itemId).name,'ko'));
   $('#invRows').innerHTML=rows.length?`<div class="table-wrap"><table class="table inv-table inv-date-table"><colgroup><col style="width:17%"><col style="width:29%"><col style="width:13%"><col style="width:13%"><col style="width:18%"><col style="width:10%"></colgroup><thead><tr><th>날짜</th><th>품목</th><th class="align-right">입고</th><th class="align-right">출고</th><th class="align-right">일자 종료 재고</th><th>상세</th></tr></thead><tbody>${rows.map(r=>{const i=map.get(r.itemId);return `<tr><td class="nowrap">${dateLabel(r.date)}</td><td>${itemCell(i)}</td><td class="align-right">${inventoryNumber(r.incoming)}</td><td class="align-right">${inventoryNumber(r.outgoing)}</td><td class="align-right ${r.balance<0?'negative':''}"><strong>${inventoryNumber(r.balance)}</strong> <span class="muted">${esc(i.unit||'개')}</span></td><td><button class="small" data-inv="history" data-id="${esc(i.id)}" data-date="${esc(r.date)}">내역</button></td></tr>`;}).join('')}</tbody></table></div>`:'<div class="empty">조회 조건에 맞는 입·출고 기록이 없습니다.</div>';
  }
 };
 $('#invSearch').oninput=e=>{inventoryQuery=e.target.value;draw();};
 $('#invTotalView').onclick=()=>{inventoryViewMode='total';renderInventory();};
 $('#invDateView').onclick=()=>{inventoryViewMode='date';renderInventory();};
 if(inventoryViewMode==='date'){
  $('#invFrom').onchange=e=>{inventoryFrom=e.target.value;draw();};$('#invTo').onchange=e=>{inventoryTo=e.target.value;draw();};$('#invAllDates').onclick=()=>{inventoryFrom=inventoryTo='';renderInventory();};
 }
 $('#invAdd').onclick=()=>inventoryItemModal();$('#invMove').onclick=()=>inventoryMoveModal();
 $('#invUpload').onclick=()=>{showView('imports');$('#importType').value='inventory';$('#importType').dispatchEvent(new Event('change'));};
 draw();
 addExcelButton('inventoryView',exportInventoryView);
}
function inventoryItemModal(id){inventoryData();const i=state.inventoryItems.find(x=>x.id===id)||{};openModal(id?'품목 수정':'품목 등록',`<div class="form-grid"><div class="field"><label>품목명 *</label><input id="invName" value="${esc(i.name||'')}"></div><div class="field"><label>품목코드</label><input id="invCode" value="${esc(i.code||'')}"></div><div class="field"><label>단위</label><input id="invUnit" value="${esc(i.unit||'개')}"></div><div class="field"><label>메모</label><input id="invMemo" value="${esc(i.memo||'')}"></div></div>`,{saveText:'저장',onSave:()=>{const name=$('#invName').value.trim();if(!name)return toast('품목명을 입력하세요.');const code=$('#invCode').value.trim();if(code&&state.inventoryItems.some(x=>x.id!==id&&norm(x.code)===norm(code)))return toast('이미 등록된 품목코드입니다.');const item={id:id||uid('inv'),name,code,unit:$('#invUnit').value.trim()||'개',memo:$('#invMemo').value};if(id)Object.assign(i,item);else state.inventoryItems.push(item);saveState();closeModal();renderInventory();}});}
function inventoryMoveModal(id='',moveId=''){inventoryData();if(!state.inventoryItems.length)return inventoryItemModal();const m=state.inventoryMoves.find(x=>x.id===moveId)||{};openModal(moveId?'입·출고 수정':'입·출고 입력',`<div class="form-grid"><div class="field"><label>품목 *</label><input id="invPickSearch" autocomplete="off" placeholder="품목명·코드 검색" value="${esc(state.inventoryItems.find(i=>i.id===(m.itemId||id))?.name||'')}"><input id="invPick" type="hidden" value="${esc(m.itemId||id)}"><div id="invPickSuggestions" class="suggestion-list"></div></div><div class="field"><label>구분</label><select id="invType"><option value="in">입고</option><option value="out" ${m.type==='out'?'selected':''}>출고</option></select></div><div class="field"><label>날짜</label><input id="invDate" type="date" value="${esc(m.date||today())}"></div><div class="field"><label>수량 *</label><input id="invQty" type="number" min="0.001" step="0.001" value="${m.qty||''}"></div><div class="field full"><label>메모</label><input id="invMoveMemo" value="${esc(m.memo||'')}"></div></div>`,{saveText:'저장',onSave:()=>{const itemId=$('#invPick').value,qty=Number($('#invQty').value),date=$('#invDate').value,type=$('#invType').value;if(!state.inventoryItems.some(i=>i.id===itemId)||!Number.isFinite(qty)||qty<=0||!date)return toast('품목·날짜·수량을 확인하세요.');const old=m.itemId===itemId?(m.type==='in'?m.qty:-m.qty):0;const balance=inventoryBalance(itemId)-old+(type==='in'?qty:-qty);if(balance<0&&!confirm('재고가 마이너스가 됩니다. 저장할까요?'))return;const entry={id:moveId||uid('move'),itemId,qty,date,type,memo:$('#invMoveMemo').value};if(moveId)Object.assign(m,entry);else state.inventoryMoves.push(entry);saveState();closeModal();renderInventory();}});bindSearchField('invPick',()=>state.inventoryItems,i=>i.name,i=>i.code||'');}
function inventoryHistory(id,onlyDate=''){const i=state.inventoryItems.find(x=>x.id===id);if(!i)return;const moves=state.inventoryMoves.filter(m=>m.itemId===id).sort((a,b)=>a.date.localeCompare(b.date));let balance=onlyDate?moves.filter(m=>m.date<onlyDate).reduce((a,m)=>a+(m.type==='in'?Number(m.qty):-Number(m.qty)),0):0;const shown=onlyDate?moves.filter(m=>m.date===onlyDate):moves;openModal(esc(i.name)+' 재고 내역'+(onlyDate?' · '+dateLabel(onlyDate):''),`<div class="muted">현재 재고 ${inventoryNumber(inventoryBalance(id))} ${esc(i.unit)} · ${esc(i.memo)}</div><div class="table-wrap"><table class="table inv-table"><thead><tr><th>날짜</th><th>구분</th><th>수량</th><th>재고</th><th>메모</th><th>관리</th></tr></thead><tbody>${shown.map(m=>{balance=inventoryRound(balance+(m.type==='in'?Number(m.qty):-Number(m.qty)));return `<tr><td>${dateLabel(m.date)}</td><td>${m.type==='in'?'입고':'출고'}</td><td>${inventoryNumber(m.qty)}</td><td>${inventoryNumber(balance)}</td><td>${esc(m.memo)}</td><td><button class="small" data-inv="editMove" data-id="${m.id}">수정</button> <button class="small" data-inv="deleteMove" data-id="${m.id}">삭제</button></td></tr>`}).join('')}</tbody></table></div>`,{wide:true});const btn=document.createElement('button');btn.className='small';btn.textContent='엑셀 다운로드';btn.onclick=()=>{let sum=0;const data=moves.map(m=>{sum=inventoryRound(sum+(m.type==='in'?Number(m.qty):-Number(m.qty)));return [m.date,m.type==='in'?'입고':'출고',Number(m.qty),sum,m.memo||''];}).filter(r=>!onlyDate||r[0]===onlyDate);return downloadXlsx(i.name+'_재고이력',[{name:'입출고 이력',headers:['날짜','구분','수량','재고','메모'],rows:data}]);};$('.modal-foot').prepend(btn);}
document.addEventListener('click',e=>{const b=e.target.closest('[data-inv]');if(!b)return;const id=b.dataset.id;switch(b.dataset.inv){case 'history':inventoryHistory(id,b.dataset.date||'');break;case 'edit':inventoryItemModal(id);break;case 'move':inventoryMoveModal(id);break;case 'editMove':inventoryMoveModal('',id);break;case 'deleteMove':{const m=state.inventoryMoves.find(x=>x.id===id);if(m&&confirm('이 입·출고 기록을 삭제하고 재고를 다시 계산할까요?')){state.inventoryMoves=state.inventoryMoves.filter(x=>x.id!==id);saveState();renderInventory();inventoryHistory(m.itemId);}break;}}});
let cloud=null, cloudBase=null, cloudUser=null, stopRevision=null, cloudEpoch=0, cloudBusy=false, cloudDirty=false, cloudLatest=0, cloudTimer=null;
function cloudStatus(s){$('#cloudStatus').textContent=s;}
function cloudSyncDetails(base,action=''){
 const at=new Date(base?.savedAt||'');
 const formatted=Number.isNaN(at.getTime())?'':new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(at);
 $('#cloudSyncTime').textContent=formatted?'최근 동기화 '+formatted:'';
 const content=base?.summary||'저장 내용 기록 없음';
 $('#cloudSyncContent').textContent=base?.data?(action?action+' · ':'')+content:'';
 $('#cloudSyncContent').title=$('#cloudSyncContent').textContent;
}
function cloudArrayFromParts(base,key){
 const values=[];for(let i=0;Object.hasOwn(base?.parts||{},key+'_'+i);i++)values.push(base.parts[key+'_'+i]);
 if(!values.length)return [];
 try{const arr=JSON.parse(values.join(''));return Array.isArray(arr)?arr:[];}catch{return [];}
}
function cloudChangeSummary(data,base){
 const names={customers:'고객',products:'상품',sales:'판매',payments:'수금',returns:'반품',paymentPlans:'수금예정',notes:'메모',periods:'영업기간',periodCustomers:'영업기간 고객',inventoryItems:'재고 품목',inventoryMoves:'입·출고',imports:'업로드'};
 const changes=[];
 for(const [key,label] of Object.entries(names)){
  const getId=r=>r.id??(r.periodId+'|'+r.customerId),prior=cloudArrayFromParts(base,key),next=Array.isArray(data[key])?data[key]:[];
  const before=new Map(prior.map(r=>[getId(r),JSON.stringify(r)])),after=new Map(next.map(r=>[getId(r),JSON.stringify(r)]));
  let added=0,updated=0,removed=0;
  for(const [id,value] of after){if(!before.has(id))added++;else if(before.get(id)!==value)updated++;}
  for(const id of before.keys())if(!after.has(id))removed++;
  if(added||updated||removed)changes.push(label+' '+[added?'추가 '+added+'건':'',updated?'수정 '+updated+'건':'',removed?'삭제 '+removed+'건':''].filter(Boolean).join('/'));
 }
 return changes.join(' · ');
}
function cloudGate(message,{login=false,actions=[]}={}){
 $('#cloudMessage').textContent=message;$('#cloudLogin').hidden=!login;$('#cloudGate').hidden=false;$('#appShell').inert=true;
 const box=$('#cloudActions');box.replaceChildren();
 for(const [label,callback] of actions){const b=document.createElement('button');b.type='button';b.textContent=label;b.onclick=callback;box.append(b);}
}
function cloudOpen(){if(!cloudUser||cloudBusy||cloudDirty)return;$('#cloudGate').hidden=true;$('#appShell').hidden=false;$('#appShell').inert=false;}
function freshData(){
 const d=today(),p={id:uid('period'),name:d.slice(0,4)+'-1 영업기간',startDate:d,endDate:'',status:'active',createdAt:d};
 return {version:4.9,selectedPeriodId:p.id,periods:[p],customers:[],products:[],sales:[],payments:[],returns:[],paymentPlans:[],notes:[],periodCustomers:[],imports:[],deletionHistory:[],inventoryItems:[],inventoryMoves:[],settings:{}};
}
function checkData(x){if(!x||!x.version||!['periods','customers','products','sales','payments','returns','paymentPlans','notes','periodCustomers','imports'].every(k=>Array.isArray(x[k]))||!x.periods.length)throw new Error('올바른 전체 백업 또는 서버 자료가 아닙니다.');return migrateState(x);}
function installCloud(data){state=checkData(data);ensureV3State();inventoryData();currentView='dashboard';ui3.customer.selectedId='';ui3.customer.query='';ui3.customer.directory.periodIds=new Set([activePeriodId()]);ui3.customer.directory.selectedId='';ui3.stats.from='';ui3.stats.to='';importContext=null;closeModal();renderAll();}
function draftDownload(){exportBackup();}
function cloudError(e,draft=false){
 cloudBusy=false;cloudDirty=draft;cloudStatus('연결 확인 필요');
 const message=e?.code==='permission-denied'?'Firestore 접근이 거부되었습니다. 프로젝트와 보안규칙 게시 여부, 사용자 UID를 확인하세요.':e?.message||'서버 연결에 실패했습니다.';
 const actions=[];
 if(draft)actions.push(['변경 내용 백업',draftDownload]);
 actions.push([draft?'최신 자료 다시 불러오기':'다시 연결',()=>{if(!draft||confirm('미저장 변경은 사라질 수 있습니다. 최신 서버 자료를 불러올까요?'))refreshCloud(true);}]);
 actions.push(['로그아웃',()=>{if(!draft||confirm('저장되지 않은 변경이 사라질 수 있습니다. 로그아웃할까요?'))cloud.logout();}]);
 cloudGate((draft?'저장 확인 실패 — 아직 저장된 것으로 간주하지 마세요.\n':'')+message,{actions});
}
async function refreshCloud(force=false){
 if(!cloudUser||cloudBusy||(!force&&cloudDirty))return;
 const epoch=cloudEpoch;cloudBusy=true;if(force)cloudGate('서버 자료 불러오는 중…');else cloudGate('다른 기기의 최신 자료를 불러오는 중…');
 try{
  const base=await cloud.load();if(epoch!==cloudEpoch)return;
  cloudBase=base;cloudLatest=base.revision;cloudDirty=false;
  if(!base.data){
    cloudBusy=false;$('#appShell').hidden=true;
    cloudGate('처음 연결했어요. 샘플 자료 없이 새로 시작하거나 기존 시험판 JSON 백업을 가져올 수 있습니다.',{actions:[
     ['새로 시작',()=>{if(!cloudBusy){installCloud(freshData());saveState();}}],
     ['기존 백업 불러오기',()=>{const f=document.createElement('input');f.type='file';f.accept='.json,application/json';f.onchange=async()=>{try{const file=f.files[0];if(!file||epoch!==cloudEpoch)return;const data=checkData(JSON.parse(await file.text()));if(!confirm('이 백업 전체를 최초 서버 자료로 등록할까요?'))return;installCloud(data);saveState();}catch(e){alert(e.message);}};f.click();}],
     ['로그아웃',()=>cloud.logout()]
    ]});return;
  }
  installCloud(base.data);cloudBusy=false;cloudStatus('동기화 완료');cloudSyncDetails(base);cloudOpen();
 }catch(e){if(epoch===cloudEpoch)cloudError(e);}
}
function maybeRefresh(){
 if(!cloudUser||cloudBusy||cloudDirty||!cloudBase||cloudLatest===cloudBase.revision)return;
 if($('#modalRoot').children.length||importContext||currentView==='imports'&&$('#importWorkspace')?.children.length){cloudStatus('새 자료 있음 · 작업 완료 후 동기화');return;}
 refreshCloud();
}
async function flushCloud(manual=false){
 if(!cloudUser||!cloudBase||cloudBusy){if(cloudUser)cloudError(new Error('서버 연결 상태를 확인하세요.'),true);return;}
 const epoch=cloudEpoch;cloudDirty=true;cloudBusy=true;cloudGate('Firebase에 저장 중…');cloudStatus('저장 중');
 try{
  ensureV3State();inventoryData();const data=JSON.parse(JSON.stringify(state));const changes=cloudChangeSummary(data,cloudBase);const summary=changes||cloudBase.summary||'변경 없음';const base=await cloud.save(data,cloudBase,summary);if(epoch!==cloudEpoch)return;
  cloudBase=base;cloudLatest=Math.max(cloudLatest,base.revision);cloudBusy=false;cloudDirty=false;cloudStatus('동기화 완료');cloudSyncDetails(base,manual&&!changes?'수동 저장 · 변경 없음 · 최근 변경':manual?'수동 저장':'');cloudOpen();toast('저장 및 동기화 완료');maybeRefresh();
 }catch(e){if(epoch===cloudEpoch)cloudError(e,true);}
}
async function initCloud(){
 if(location.protocol==='file:'){cloudGate('이 버전은 Firebase 로그인용입니다. 압축을 푼 파일을 GitHub에 올리고 배포 주소로 접속해 주세요.');return;}
 try{cloud=await import('./firebase-cloud.js');}catch(e){cloudGate('Firebase 모듈을 불러오지 못했습니다. 인터넷 연결을 확인하세요.',{actions:[['다시 시도',()=>location.reload()]]});return;}
 $('#cloudLogin').onsubmit=async e=>{e.preventDefault();const btn=e.target.querySelector('button');btn.disabled=true;$('#cloudMessage').textContent='로그인 중…';try{await cloud.login($('#loginEmail').value.trim(),$('#loginPassword').value,$('#loginKeep').checked);$('#loginPassword').value='';}catch(e){$('#cloudMessage').textContent='로그인 실패. 이메일·비밀번호와 Firebase 인증 설정을 확인해 주세요.';}finally{btn.disabled=false;}};
 $('#cloudSave').onclick=()=>{if(!cloudBusy&&!cloudDirty&&cloudUser&&cloudBase){if($('#modalRoot').children.length||importContext)return toast('입력·업로드 화면을 먼저 최종 반영하거나 닫아주세요.');flushCloud(true);}};
 $('#cloudLogout').onclick=()=>{if(confirm('로그아웃할까요?'))cloud.logout();};
 cloud.watchAuth(async user=>{
  const epoch=++cloudEpoch;stopRevision?.();stopRevision=null;clearInterval(cloudTimer);cloudTimer=null;cloudUser=null;cloudBase=null;cloudBusy=false;cloudDirty=false;cloudLatest=0;state=freshData();importContext=null;closeModal();$('#appShell').hidden=true;$('#appShell').inert=true;
  cloudSyncDetails(null);for(const el of $$('.view'))el.replaceChildren();$('#toastRoot').replaceChildren();$('#topAlerts').replaceChildren();
  if(!user){cloudGate('등록된 계정으로 로그인하세요.',{login:true});return;}
  if(user.uid!==cloud.allowedUid){await cloud.logout();$('#cloudMessage').textContent='허용된 사용자 계정이 아닙니다.';return;}
  cloudUser=user;await refreshCloud(true);if(epoch!==cloudEpoch)return;
  try{stopRevision=cloud.watchRevision(r=>{cloudLatest=r;maybeRefresh();},e=>{if(!cloudBusy&&!cloudDirty)cloudError(e);});cloudTimer=setInterval(maybeRefresh,1500);}catch(e){cloudError(e);}
 });
 window.addEventListener('beforeunload',e=>{if(cloudDirty){e.preventDefault();e.returnValue='';}});
}
initCloud();

})();
