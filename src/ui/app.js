'use strict';
const $ = (s, el=document) => el.querySelector(s);
const money = (c) => (Number(c||0)/100).toLocaleString('ar-EG', {maximumFractionDigits:2}) + ' ج';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (m)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
let token = localStorage.getItem('hawrs_token') || '';
let me = null, settings = {}, shift = null, items = [], cart = [], screen = 'pos';

async function api(method, path, body) {
  const r = await fetch(path, { method, headers: {'Content-Type':'application/json','x-token':token}, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(()=>({}));
  if (!r.ok) throw new Error(data.error || 'حدث خطأ');
  return data;
}
function showErr(e){ const d=document.createElement('div'); d.className='err'; d.textContent=e.message||e; $('#app').prepend(d); setTimeout(()=>d.remove(),6000); }
function showOk(msg){ const d=document.createElement('div'); d.className='ok'; d.textContent=msg; $('#app').prepend(d); setTimeout(()=>d.remove(),5000); }

async function boot(){
  const st = await api('GET','/api/status');
  if (!st.activated) return activationScreen(st);
  if (!st.has_owner) return setupScreen();
  if (token) { try { const m = await api('GET','/api/me'); me=m.user; settings=m.settings; shift=m.shift; return shell(); } catch { token=''; } }
  loginScreen();
}
function activationScreen(st){
  $('#app').innerHTML = `<div class="center"><div class="card">
    <h1>حورص</h1><p>أهلًا بيك. البرنامج محتاج تفعيل مرة واحدة على الجهاز ده.</p>
    <p>ابعت <b>رقم الجهاز</b> ده لعمرو حويلة:</p><div class="machine">${esc(st.machine_id)}</div>
    <label>اكتب كود التفعيل</label><textarea id="code" rows="3" dir="ltr" placeholder="الصق الكود هنا"></textarea>
    <button class="btn" style="width:100%" onclick="activate()">تفعيل البرنامج</button>
    <p class="muted">بعد التفعيل البرنامج بيشتغل على الجهاز ده على طول، ولو اتنقل لجهاز تاني هيطلب كود جديد.</p>
  </div></div>`;
}
async function activate(){ try{ await api('POST','/api/activate',{code:$('#code').value}); boot(); }catch(e){ showErr(e); } }
function setupScreen(){
  $('#app').innerHTML = `<div class="center"><div class="card"><h1>حورص</h1>
    <p>إنشاء حساب صاحب المحل (أول مرة بس)</p>
    <label>الاسم</label><input id="name" value="صاحب المحل">
    <label>الرقم السري (4 لـ 8 أرقام)</label><input id="pin" type="password" inputmode="numeric">
    <button class="btn" style="width:100%" onclick="setup()">إنشاء ودخول</button></div></div>`;
}
async function setup(){ try{ const r=await api('POST','/api/setup',{name:$('#name').value,pin:$('#pin').value}); token=r.token; localStorage.setItem('hawrs_token',token); boot(); }catch(e){showErr(e);} }
function loginScreen(){
  $('#app').innerHTML = `<div class="center"><div class="card"><h1>حورص</h1>
    <label>الرقم السري</label><input id="pin" type="password" inputmode="numeric" onkeydown="if(event.key==='Enter')login()">
    <button class="btn" style="width:100%" onclick="login()">دخول</button></div></div>`;
  $('#pin').focus();
}
async function login(){ try{ const r=await api('POST','/api/login',{pin:$('#pin').value}); token=r.token; localStorage.setItem('hawrs_token',token); boot(); }catch(e){showErr(e);} }
function logout(){ token=''; localStorage.removeItem('hawrs_token'); me=null; boot(); }

const SCREENS = [['pos','غرفة القياس (الكاشير)'],['items','الرفوف والمخزون'],['orders','سجل الأوردرات'],['customers','العملاء والآجل'],['shifts','الورديات والدرج'],['stocktake','الجرد'],['reports','التقارير'],['more','الموردين والمصروفات'],['settings','الإعدادات']];
// Cashier sells only: stocktake, reports, suppliers and expenses are the
// owner's screens (the server also enforces this with 403).
const OWNER_SCREENS = ['stocktake','reports','more'];
function shell(){
  const nav = SCREENS.filter(([k]) => me.role==='owner' || !OWNER_SCREENS.includes(k))
    .map(([k,label])=>`<button class="${screen===k?'active':''}" onclick="go('${k}')">${label}</button>`).join('');
  $('#app').innerHTML = `<header><h1>حورص</h1><span class="store">${esc(settings.store_name||'')}</span>
    <span>${esc(me.name)} (${me.role==='owner'?'صاحب المحل':'كاشير'})</span>
    <span>${shift ? 'وردية مفتوحة' : '<b style="color:#ffb3b3">لا توجد وردية مفتوحة</b>'}</span>
    <nav>${nav}</nav><button class="btn danger" onclick="logout()">خروج</button></header><main id="main"></main>`;
  render();
}
async function go(k){ screen=k; const m=await api('GET','/api/me'); shift=m.shift; settings=m.settings; shell(); }
async function render(){
  if (me.role!=='owner' && OWNER_SCREENS.includes(screen)) screen='pos';
  try{
    if (screen==='pos') return posScreen();
    if (screen==='items') return itemsScreen();
    if (screen==='orders') return ordersScreen();
    if (screen==='customers') return customersScreen();
    if (screen==='shifts') return shiftsScreen();
    if (screen==='stocktake') return stocktakeScreen();
    if (screen==='reports') return reportsScreen();
    if (screen==='more') return moreScreen();
    if (screen==='settings') return settingsScreen();
  }catch(e){ showErr(e); }
}
const stockCls = (n)=> n<=0?'stock-out':(n<=Number(settings.low_stock||3)?'stock-low':'stock-ok');
const stockTxt = (n)=> n<=0?'خلص':(n<=Number(settings.low_stock||3)?'قرب يخلص ('+n+')':'متوفر '+n);

/* POS */
async function posScreen(){
  items = await api('GET','/api/items');
  $('#main').innerHTML = `<div class="cols"><div>
    <div class="card"><label>ابحث أو امسح باركود واضغط Enter</label>
    <input id="search" placeholder="اسم الصنف أو كود الباركود" oninput="drawItems()" onkeydown="if(event.key==='Enter')scanCode(this.value)">
    <div class="grid" id="pos-items"></div></div></div>
    <div><div class="card"><h2>الفاتورة</h2><div id="cart"></div>
    <label>اسم العميل</label><input id="cname">
    <label>رقم تليفون العميل</label><input id="cphone" inputmode="tel">
    <label>العنوان (اختياري)</label><input id="caddr">
    <label>خصم %</label><input id="disc" type="number" value="0" min="0" max="100" oninput="drawCart()">
    <label>كوبون</label><input id="coupon">
    <label>طريقة الدفع</label><select id="pay"><option value="cash">كاش</option><option value="card">كارت</option><option value="credit">آجل</option></select>
    <label>المقدم (للآجل)</label><input id="paid" type="number" value="0">
    <div class="total-bar" id="total">0 ج</div><br>
    <button class="btn" style="width:100%;font-size:22px" onclick="checkout()">تأكيد البيع وطباعة الفاتورة</button>
    </div></div></div>`;
  drawItems(); drawCart();
}
function drawItems(){
  const term = ($('#search')?.value||'').trim();
  $('#pos-items').innerHTML = items.filter(i=>!term||i.name.includes(term)||i.variants.some(v=>v.barcode===term)).map(i=>`
    <div class="item-card">${i.photo?`<img src="${esc(i.photo)}">`:''}<h3>${esc(i.name)}</h3>
    <span class="price">${money(i.sale_c)}</span>
    ${i.variants.map(v=>`<button class="btn secondary" style="margin:4px" ${v.stock<=0?'disabled':''} onclick="addCart(${v.id})">${esc(v.size)} / ${esc(v.color)} — <span class="${stockCls(v.stock)}">${stockTxt(v.stock)}</span></button>`).join('')}
    </div>`).join('') || '<p>لا توجد أصناف. ضيف أصناف من الرفوف والمخزون.</p>';
}
function scanCode(code){
  for (const i of items) { const v=i.variants.find(v=>v.barcode===code.trim()); if (v){ addCart(v.id); $('#search').value=''; drawItems(); return; } }
  showErr(new Error('الباركود غير معروف'));
}
function findVariant(id){ for (const i of items){ const v=i.variants.find(v=>v.id===id); if(v) return {item:i,v}; } }
function addCart(vid){ const ex=cart.find(c=>c.variant_id===vid); if(ex) ex.qty++; else cart.push({variant_id:vid,qty:1}); drawCart(); }
function drawCart(){
  if(!$('#cart')) return;
  let subtotal=0;
  $('#cart').innerHTML = cart.map((c,idx)=>{ const {item,v}=findVariant(c.variant_id); subtotal+=item.sale_c*c.qty;
    return `<p><b>${esc(item.name)}</b> ${esc(v.size)}/${esc(v.color)} × <input type="number" style="width:80px;display:inline" value="${c.qty}" min="1" onchange="cart[${idx}].qty=Number(this.value);drawCart()"> = ${money(item.sale_c*c.qty)}
    <button class="btn danger" onclick="cart.splice(${idx},1);drawCart()">حذف</button></p>`; }).join('') || '<p class="muted">اختر صنفًا من الرف</p>';
  const disc = Math.round(subtotal*Number($('#disc')?.value||0)/100);
  $('#total').textContent = money(subtotal-disc) + (disc?` (بعد خصم ${money(disc)})`:'');
}
async function checkout(){
  try{
    const o = await api('POST','/api/orders',{lines:cart,discount_percent:Number($('#disc').value||0),coupon:$('#coupon').value||null,
      pay_method:$('#pay').value,paid:Number($('#paid').value||0),customer_name:$('#cname').value||null,customer_phone:$('#cphone').value||null,customer_address:$('#caddr').value||null});
    cart=[]; showOk('تم البيع: '+o.invoice+' الإجمالي '+money(o.total_c));
    printInvoice(o); go('pos');
  }catch(e){ showErr(e); }
}
function printInvoice(o){
  $('#print-area').innerHTML = `<div class="receipt"><h2>${esc(o.settings?.store_name||settings.store_name||'حورص')}</h2>
    <p style="text-align:center">${esc(o.settings?.store_phone||'')}</p>
    <p>فاتورة ${esc(o.invoice)} — ${new Date(o.created_at).toLocaleString('ar-EG')}</p>
    ${o.customer_name?`<p>العميل: ${esc(o.customer_name)} ${esc(o.customer_phone||'')}</p>`:''}
    <table><tr><th>الصنف</th><th>المقاس/اللون</th><th>الكمية</th><th>السعر</th><th>الإجمالي</th></tr>
    ${o.items.map(i=>`<tr><td>${esc(i.item_name)}</td><td>${esc(i.size)}/${esc(i.color)}</td><td>${i.qty}</td><td>${money(i.price_c)}</td><td>${money(i.price_c*i.qty)}</td></tr>`).join('')}</table>
    <p>المجموع: ${money(o.subtotal_c)} ${o.discount_c?'— خصم: '+money(o.discount_c):''} ${o.tax_c?'— ضريبة: '+money(o.tax_c):''}</p>
    <h3>الإجمالي: ${money(o.total_c)}</h3>
    <p>${o.pay_method==='credit'?`المقدم: ${money(o.paid_c)} — المتبقي آجل: ${money(o.total_c-o.paid_c)}`:o.pay_method==='card'?'الدفع: كارت':'الدفع: كاش'}</p>
    <p style="text-align:center">شكرًا لزيارتكم</p></div>`;
  window.print();
}

/* Items */
let photoData = '';
async function itemsScreen(){
  items = await api('GET','/api/items');
  $('#main').innerHTML = `${me.role==='owner'?`<div class="card"><h2>إضافة صنف</h2>
    <label>اسم الصنف</label><input id="iname">
    <label>صورة الصنف</label><input type="file" accept="image/*" onchange="readPhoto(this)">
    <label>سعر الشراء</label><input id="ipurchase" type="number">
    <label>سعر البيع</label><input id="isale" type="number">
    <label>المقاسات والألوان والمخزون (سطر لكل مقاس/لون: مقاس,لون,كمية)</label>
    <textarea id="ivariants" rows="4" placeholder="M,أسود,10&#10;L,أسود,5"></textarea>
    <button class="btn" onclick="addItem()">حفظ الصنف</button></div>`:''}
    <div class="grid">${items.map(i=>`<div class="item-card">${i.photo?`<img src="${esc(i.photo)}">`:''}
      <h3>${esc(i.name)}</h3><span class="price">${money(i.sale_c)}</span>
      ${me.role==='owner'?`<p>الشراء: ${money(i.purchase_c)} — هامش القطعة: ${money(i.sale_c-i.purchase_c)}</p>`:''}
      <table>${i.variants.map(v=>`<tr><td>${esc(v.size)}/${esc(v.color)}</td><td class="${stockCls(v.stock)}">${stockTxt(v.stock)}</td><td dir="ltr">${esc(v.barcode)}</td></tr>`).join('')}</table>
      <button class="btn secondary" onclick="printLabels(${i.id})">ملصقات باركود</button>
      ${me.role==='owner'?`<button class="btn danger" onclick="delItem(${i.id})">حذف</button>`:''}
    </div>`).join('')}</div>`;
}
function readPhoto(input){ const f=input.files[0]; if(!f) return; const r=new FileReader(); r.onload=()=>photoData=r.result; r.readAsDataURL(f); }
async function addItem(){
  try{
    const variants = $('#ivariants').value.split('\n').filter(Boolean).map(line=>{ const [size,color,stock]=line.split(',').map(s=>s.trim()); return {size,color,stock:Number(stock||0)}; });
    await api('POST','/api/items',{name:$('#iname').value,photo:photoData||null,purchase:Number($('#ipurchase')?.value||0),sale:Number($('#isale').value||0),variants});
    photoData=''; showOk('تم حفظ الصنف'); itemsScreen();
  }catch(e){showErr(e);}
}
async function delItem(id){ if(!confirm('حذف الصنف نهائيًا؟'))return; try{ await api('DELETE','/api/items/'+id); itemsScreen(); }catch(e){showErr(e);} }
function printLabels(itemId){
  const i = items.find(x=>x.id===itemId);
  $('#print-area').innerHTML = `<div class="labels">${i.variants.map(v=>`<div class="label"><b>${esc(i.name)}</b><br>${esc(v.size)} / ${esc(v.color)}<br><span class="barcode">|||| ${esc(v.barcode)} ||||</span><br>${money(i.sale_c)}</div>`).join('')}</div>`;
  window.print();
}

/* Orders */
async function ordersScreen(){
  $('#main').innerHTML = `<div class="card"><label>ابحث برقم الفاتورة أو تليفون العميل أو اسمه</label>
    <input id="q" oninput="drawOrders()"><div id="orders"></div></div>`;
  drawOrders();
}
async function drawOrders(){
  const rows = await api('GET','/api/orders?q='+encodeURIComponent($('#q')?.value||''));
  $('#orders').innerHTML = `<table><tr><th>الفاتورة</th><th>الوقت</th><th>العميل</th><th>الإجمالي</th><th>الدفع</th><th>الحالة</th>${me.role==='owner'?'<th>المكسب</th>':''}<th></th></tr>
    ${rows.map(o=>`<tr><td>${esc(o.invoice)}</td><td>${new Date(o.created_at).toLocaleString('ar-EG')}</td><td>${esc(o.customer_name||'')} ${esc(o.customer_phone||'')}</td>
    <td><b>${money(o.total_c)}</b></td><td>${{cash:'كاش',card:'كارت',credit:'آجل'}[o.pay_method]}</td><td>${{completed:'مكتملة',returned:'مرتجعة',exchanged:'استبدال'}[o.status]}</td>
    ${me.role==='owner'?`<td>${money(o.profit_c)}</td>`:''}
    <td><button class="btn secondary" onclick="reprint(${o.id})">إعادة طباعة</button>
    ${me.role==='owner'&&o.status==='completed'?`<button class="btn warn" onclick="returnOrder(${o.id},false)">مرتجع</button><button class="btn warn" onclick="returnOrder(${o.id},true)">استبدال</button>`:''}</td></tr>`).join('')}</table>`;
}
async function reprint(id){ printInvoice(await api('GET','/api/orders/'+id)); }
async function returnOrder(id,exchange){ if(!confirm(exchange?'تأكيد الاستبدال؟ القطعة البديلة تتباع بفاتورة جديدة':'تأكيد المرتجع ورد الفلوس؟'))return;
  try{ await api('POST',`/api/orders/${id}/return`,{exchange}); showOk('تم'); drawOrders(); }catch(e){showErr(e);} }

/* Customers */
async function customersScreen(){
  const rows = await api('GET','/api/customers');
  $('#main').innerHTML = `<div class="card"><h2>العملاء والآجل</h2><table><tr><th>الاسم</th><th>التليفون</th><th>العنوان</th><th>الدين الحالي</th><th>سداد</th></tr>
    ${rows.map(c=>`<tr><td>${esc(c.name||'')}</td><td dir="ltr">${esc(c.phone||'')}</td><td>${esc(c.address||'')}</td>
    <td class="${c.debt_c>0?'stock-out':'stock-ok'}">${money(c.debt_c)}</td>
    <td>${c.debt_c>0?`<input type="number" id="pay-${c.id}" style="width:110px;display:inline"> <button class="btn" onclick="payDebt(${c.id})">سداد كاش</button>`:''}</td></tr>`).join('')}</table></div>`;
}
async function payDebt(id){ try{ await api('POST',`/api/customers/${id}/pay`,{amount:Number($('#pay-'+id).value||0)}); showOk('تم السداد'); customersScreen(); }catch(e){showErr(e);} }

/* Shifts */
async function shiftsScreen(){
  const cur = await api('GET','/api/shifts/current');
  const rows = await api('GET','/api/shifts');
  $('#main').innerHTML = `<div class="card"><h2>الوردية الحالية</h2>
    ${cur?`<p>مفتوحة من ${new Date(cur.opened_at).toLocaleString('ar-EG')} — العهدة ${money(cur.float_c)}</p>
      <p class="kpi">المتوقع في الدرج الآن: ${money(cur.expected_c)}</p>
      <label>عدّ الدرج واكتب المبلغ الفعلي</label><input id="counted" type="number">
      <button class="btn danger" onclick="closeShift()">قفل الوردية واليوم</button>`
    :`<label>العهدة اللي في الدرج أول الوردية</label><input id="float" type="number" value="0">
      <button class="btn" onclick="openShift()">فتح وردية</button>`}</div>
    <div class="card"><h2>ورديات سابقة</h2><table><tr><th>فتح</th><th>قفل</th><th>العهدة</th><th>المتوقع</th><th>المعدود</th><th>الفرق</th></tr>
    ${rows.map(s=>`<tr><td>${new Date(s.opened_at).toLocaleString('ar-EG')}</td><td>${s.closed_at?new Date(s.closed_at).toLocaleString('ar-EG'):'مفتوحة'}</td>
      <td>${money(s.float_c)}</td><td>${s.expected_c==null?'—':money(s.expected_c)}</td><td>${s.counted_c==null?'—':money(s.counted_c)}</td>
      <td class="${s.diff_c<0?'stock-out':s.diff_c>0?'stock-low':'stock-ok'}">${s.diff_c==null?'—':(s.diff_c<0?'عجز '+money(-s.diff_c):s.diff_c>0?'زيادة '+money(s.diff_c):'مظبوط')}</td></tr>`).join('')}</table></div>`;
}
async function openShift(){ try{ await api('POST','/api/shifts/open',{float:Number($('#float').value||0)}); go('shifts'); }catch(e){showErr(e);} }
async function closeShift(){ try{ const s=await api('POST','/api/shifts/close',{counted:Number($('#counted').value||0)});
  showOk(`اتقفل اليوم. المتوقع ${money(s.expected_c)} والمعدود ${money(s.counted_c)} والفرق ${s.diff_c<0?'عجز '+money(-s.diff_c):s.diff_c>0?'زيادة '+money(s.diff_c):'صفر'}`); go('shifts'); }catch(e){showErr(e);} }

/* Stocktake */
let stocktakeId = null;
async function stocktakeScreen(){
  $('#main').innerHTML = `<div class="card"><h2>جرد المخزون</h2>
    <button class="btn" onclick="startStocktake()">بدء جرد جديد</button><div id="st"></div></div>`;
}
async function startStocktake(){
  try{ const st = await api('POST','/api/stocktakes',{}); stocktakeId=st.id;
    $('#st').innerHTML = `<table><tr><th>الصنف</th><th>المقاس/اللون</th><th>على السيستم</th><th>العد الفعلي</th></tr>
      ${st.lines.map(l=>`<tr><td>${esc(l.item_name)}</td><td>${esc(l.size)}/${esc(l.color)}</td><td>${l.system_qty}</td>
      <td><input type="number" id="st-${l.variant_id}" value="${l.system_qty}" style="width:110px"></td></tr>`).join('')}</table>
      <button class="btn secondary" onclick="saveStocktake()">حفظ العد</button>
      ${me.role==='owner'?'<button class="btn danger" onclick="applyStocktake()">تطبيق الجرد (صاحب المحل)</button>':'<p class="muted">تطبيق الجرد بصلاحية صاحب المحل.</p>'}`;
    window._stLines = st.lines;
  }catch(e){showErr(e);}
}
async function saveStocktake(){ const lines=window._stLines.map(l=>({variant_id:l.variant_id,counted:Number($('#st-'+l.variant_id).value)}));
  await api('PUT',`/api/stocktakes/${stocktakeId}/lines`,{lines}); showOk('اتحفظ العد'); }
async function applyStocktake(){ try{ await saveStocktake(); const r=await api('POST',`/api/stocktakes/${stocktakeId}/apply`,{});
  showOk(`اتطبق الجرد: ${r.diff_lines} سطر فيه فرق، صافي الفرق ${r.net_diff}`); }catch(e){showErr(e);} }

/* Reports */
async function reportsScreen(){
  const today = new Date().toISOString().slice(0,10);
  $('#main').innerHTML = `<div class="card"><label>من</label><input type="date" id="from" value="${today}">
    <label>إلى</label><input type="date" id="to" value="${today}">
    <button class="btn" onclick="drawReport()">عرض التقرير</button><div id="rep"></div></div>`;
  drawReport();
}
async function drawReport(){
  const r = await api('GET',`/api/reports?from=${$('#from').value}&to=${$('#to').value}`);
  $('#rep').innerHTML = `<div class="grid">
    ${[['المبيعات',r.sales_c],['ربح البيع',r.profit_c],['المصروفات',r.expenses_c],['صافي الربح',r.net_profit_c],['كاش',r.cash_c],['كارت',r.card_c],['آجل',r.credit_c],['خصومات وكوبونات',r.discount_c],['مشتريات (لا تُخصم مرتين)',r.purchases_c],['آجل مستحق حاليًا',r.debt_c]]
      .map(([k,v])=>`<div class="card"><div class="muted">${k}</div><div class="kpi">${money(v)}</div></div>`).join('')}
    </div><p>${r.invoices} فاتورة — ${r.pieces} قطعة</p>
    <h3>تنبيه مخزون قليل</h3>${r.low_stock.map(v=>`<p class="${stockCls(v.stock)}">${esc(v.item_name)} ${esc(v.size)}/${esc(v.color)}: ${stockTxt(v.stock)}</p>`).join('')||'<p>لا شيء</p>'}`;
}

/* Suppliers / expenses / offers */
async function moreScreen(){
  items = await api('GET','/api/items');
  const expenses = me.role==='owner' ? await api('GET','/api/expenses') : [];
  const offers = await api('GET','/api/offers');
  let sup = {suppliers:[],purchases:[]};
  if (me.role==='owner') sup = await api('GET','/api/suppliers');
  $('#main').innerHTML = `
  <div class="card"><h2>مصروف</h2><label>الوصف</label><input id="exdesc"><label>المبلغ</label><input id="examt" type="number">
    <button class="btn" onclick="addExpense()">تسجيل مصروف</button>
    <table>${expenses.map(e=>`<tr><td>${esc(e.description)}</td><td>${money(e.amount_c)}</td><td>${new Date(e.created_at).toLocaleString('ar-EG')}</td></tr>`).join('')}</table></div>
  ${me.role==='owner'?`<div class="card"><h2>الموردين والمشتريات</h2>
    <label>مورد جديد</label><input id="supname"><button class="btn secondary" onclick="addSupplier()">إضافة مورد</button>
    <label>المورد</label><select id="pursup">${sup.suppliers.map(s=>`<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select>
    <label>الوصف</label><input id="purdesc"><label>المبلغ</label><input id="puramt" type="number">
    <label>استلام بضاعة في المخزون (اختياري)</label>
    <select id="purvariant"><option value="">بدون استلام مخزون</option>
    ${items.flatMap(i=>i.variants.map(v=>`<option value="${v.id}">${esc(i.name)} ${esc(v.size)}/${esc(v.color)} (الحالي ${v.stock})</option>`)).join('')}</select>
    <label>الكمية المستلمة</label><input id="purqty" type="number" value="0">
    <button class="btn" onclick="addPurchase()">تسجيل مشتريات</button>
    <table>${sup.purchases.map(p=>`<tr><td>${esc(p.description||'')}</td><td>${money(p.amount_c)}</td><td>${p.qty?'استلام '+p.qty+' قطعة':''}</td>
      <td><button class="btn danger" onclick="delPurchase(${p.id})">حذف</button></td></tr>`).join('')}</table></div>
  <div class="card"><h2>العروض والكوبونات</h2><label>الكود</label><input id="offcode"><label>نسبة الخصم %</label><input id="offpct" type="number">
    <label>حد أدنى للفاتورة</label><input id="offmin" type="number" value="0">
    <button class="btn" onclick="addOffer()">إضافة كوبون</button>
    <table>${offers.map(o=>`<tr><td>${esc(o.code)}</td><td>${o.percent}%</td><td>من ${money(o.min_total_c)}</td></tr>`).join('')}</table></div>`:''}`;
}
async function addExpense(){ try{ await api('POST','/api/expenses',{description:$('#exdesc').value,amount:Number($('#examt').value||0)}); moreScreen(); }catch(e){showErr(e);} }
async function addSupplier(){ try{ await api('POST','/api/suppliers',{name:$('#supname').value}); moreScreen(); }catch(e){showErr(e);} }
async function addPurchase(){ try{ await api('POST','/api/purchases',{supplier_id:Number($('#pursup').value)||null,description:$('#purdesc').value,amount:Number($('#puramt').value||0),variant_id:Number($('#purvariant').value)||null,qty:Number($('#purqty').value||0)}); showOk('اتسجلت المشتريات'); moreScreen(); }catch(e){showErr(e);} }
async function delPurchase(id){ try{ await api('DELETE','/api/purchases/'+id); moreScreen(); }catch(e){showErr(e);} }
async function addOffer(){ try{ await api('POST','/api/offers',{code:$('#offcode').value,percent:Number($('#offpct').value||0),min_total:Number($('#offmin').value||0)}); moreScreen(); }catch(e){showErr(e);} }

/* Settings */
async function settingsScreen(){
  const users = me.role==='owner' ? await api('GET','/api/users') : [];
  const audit = me.role==='owner' ? await api('GET','/api/audit') : [];
  $('#main').innerHTML = `<div class="card"><h2>بيانات المحل على الفاتورة</h2>
    <label>اسم المحل</label><input id="sname" value="${esc(settings.store_name||'')}">
    <label>تليفون المحل</label><input id="sphone" value="${esc(settings.store_phone||'')}">
    <label>نسبة الضريبة %</label><input id="stax" type="number" value="${esc(settings.tax_percent||'0')}">
    <label>حد تنبيه المخزون القليل</label><input id="slow" type="number" value="${esc(settings.low_stock||'3')}">
    ${me.role==='owner'?'<button class="btn" onclick="saveSettings()">حفظ</button>':''}</div>
  ${me.role==='owner'?`<div class="card"><h2>المستخدمين</h2>
    <table>${users.map(u=>`<tr><td>${esc(u.name)}</td><td>${u.role==='owner'?'صاحب محل':'كاشير'}</td></tr>`).join('')}</table>
    <label>اسم مستخدم جديد</label><input id="uname">
    <label>الدور</label><select id="urole"><option value="cashier">كاشير</option><option value="owner">صاحب محل</option></select>
    <label>الرقم السري</label><input id="upin" type="password" inputmode="numeric">
    <button class="btn" onclick="addUser()">إضافة مستخدم</button></div>
  <div class="card"><h2>النسخة الاحتياطية</h2>
    <p>البرنامج بيعمل نسخة احتياطية تلقائية كل يوم. كمان تقدر تنزّل نسخة يدوية أو تسترجع نسخة.</p>
    <button class="btn secondary" onclick="downloadBackup()">تنزيل نسخة احتياطية</button>
    <label>استرجاع نسخة (هيستبدل البيانات الحالية)</label><input type="file" accept=".json" onchange="restoreBackup(this)"></div>
  <div class="card"><h2>سجل الرقابة</h2><table>${audit.map(a=>`<tr><td>${new Date(a.created_at).toLocaleString('ar-EG')}</td><td>${esc(a.user_name||'')}</td><td>${esc(a.action)}</td><td>${esc(a.details||'')}</td></tr>`).join('')}</table></div>`:''}`;
}
async function saveSettings(){ try{ settings=await api('PUT','/api/settings',{store_name:$('#sname').value,store_phone:$('#sphone').value,tax_percent:$('#stax').value,low_stock:$('#slow').value}); showOk('اتحفظت الإعدادات'); shell(); }catch(e){showErr(e);} }
async function addUser(){ try{ await api('POST','/api/users',{name:$('#uname').value,role:$('#urole').value,pin:$('#upin').value}); settingsScreen(); }catch(e){showErr(e);} }
async function downloadBackup(){ const data=await api('GET','/api/backup');
  const a=document.createElement('a'); a.href=URL.createObjectURL(new Blob([JSON.stringify(data,null,1)],{type:'application/json'}));
  a.download='hawrs-backup-'+new Date().toISOString().slice(0,10)+'.json'; a.click(); }
async function restoreBackup(input){ if(!confirm('الاسترجاع هيستبدل كل البيانات الحالية. متأكد؟'))return;
  try{ const data=JSON.parse(await input.files[0].text()); await api('POST','/api/restore',data); logout(); }catch(e){showErr(e);} }

boot().catch(showErr);
