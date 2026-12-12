(function adminRateList(){
const urlParams=new URLSearchParams(window.location.search),_id=urlParams.get('value1');
let allData=[],filteredData=[],currentPage=1,rowsPerPage=50,globalRate=null;
const itemsByKey=new Map();

// ─── Chain pricing rules (lab admin = chain root) ───────────────────────────
// Price given to the franchisee = My Price (billing price) + rate %. It can never be
// above the MRP, nor below the floor the server sends (your own price below the lab admin,
// or the franchisee's parent's price); for the lab admin going below the billing price is
// allowed but flagged. A price above what the franchisee's own users pay raises them too
// (after confirmation). Only rows changed on this page (row edit or "Apply to All") are
// saved; untouched rows keep their price.
const round2=n=>Math.round((Number(n)+Number.EPSILON)*100)/100;
const toNum=v=>{const n=parseFloat(v);return Number.isFinite(n)?n:null};
const money=n=>Number.isFinite(n)?round2(n).toFixed(2):'—';
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const keyOf=item=>`${item._type}:${item._id}`;
const nameOf=item=>item.packageName||item.testName||item.panelName||'';
const priceFromRate=(item,rate)=>round2(item._own*(1+rate/100));
const rateFromPrice=(item,price)=>item._own>0&&Number.isFinite(price)?round2(((price-item._own)/item._own)*100):null;

function pendingPrice(item){
    if(item._manualPrice!==undefined)return item._manualPrice; // NaN = invalid input
    if(item._globalRate!==undefined)return priceFromRate(item,item._globalRate);
    return undefined;
}
const isPending=item=>pendingPrice(item)!==undefined;

function checkPrice(item,price){
    if(!Number.isFinite(price)||price<=0)return{level:'error',msg:item._own>0?'❌ Sahi Rate(%) ya Final Price daalein':'❌ Billing price 0 hai — Final Price seedha daalein'};
    if(item._mrp>0&&price>item._mrp+0.001)return{level:'error',msg:`❌ Final ₹${money(price)} MRP ₹${money(item._mrp)} se zyada nahi ho sakta`};
    if(item._min!==null&&price<item._min-0.001)return{level:'error',msg:`❌ Final ₹${money(price)} ${item._isRoot?'is franchisee ke parent ki price':'aapki apni price'} ₹${money(item._min)} se kam nahi ho sakta`};
    if(price<item._own-0.001)return{level:'warn',msg:`⚠️ Final ₹${money(price)} aapki billing price ₹${money(item._own)} se kam hai`};
    const below=downlineBelow(item,price);
    if(below.count)return{level:'raise',msg:`ℹ️ Is franchisee ke ${below.count} user(s) ise ₹${money(below.lowest)} se le rahe hain — save par unki price bhi ₹${money(price)} ho jayegi`};
    return{level:'ok',msg:''};
}

// The franchisee's own users who pay less than `price` (raised to it on save)
function downlineBelow(item,price){
    const below=(item._downline||[]).filter(p=>p<price-0.001);
    return{count:below.length,lowest:below.length?Math.min(...below):null};
}

function rowState(item){
    const pending=pendingPrice(item);
    if(pending!==undefined){
        if(item._serverError)return{price:pending,pending:true,level:'error',msg:`❌ ${item._serverError}`};
        return{price:pending,pending:true,...checkPrice(item,pending)};
    }
    const saved=item._saved;
    if(saved===null)return{price:null,pending:false,level:'none',msg:'Ye item abhi is franchisee ko assign nahi hai'};
    if(item._mrp>0&&saved>item._mrp+0.001)return{price:saved,pending:false,level:'warn',msg:`⚠️ Purani price ₹${money(saved)} MRP ₹${money(item._mrp)} se zyada hai. Rate badal kar save karein.`};
    if(item._min!==null&&saved<item._min-0.001)return{price:saved,pending:false,level:'warn',msg:`⚠️ Purani price ₹${money(saved)} ${item._isRoot?'parent ki price':'aapki apni price'} ₹${money(item._min)} se kam hai. Ise ₹${money(item._min)} ya zyada karke save karein.`};
    return{price:saved,pending:false,level:'saved',msg:''};
}

function showLoader(msg='Loading data…'){document.getElementById('loaderMsg').textContent=msg;document.getElementById('pageLoader').style.display='flex'}
function hideLoader(){document.getElementById('pageLoader').style.display='none'}
function showToast(msg,type='success'){const t=document.getElementById('toast');t.textContent=msg;t.className=`show ${type}`;setTimeout(()=>{t.className=''},3500)}
function setText(id,value){const el=document.getElementById(id);if(el)el.textContent=value}
function showSkeletonRows(n=10){const tbody=document.getElementById('test-list');tbody.innerHTML='';const w=['30%','80%','100%','55%','55%','45%','55%','70%','55%'];for(let i=0;i<n;i++){const tr=document.createElement('tr');tr.className='skeleton-row';for(let c=0;c<9;c++){const td=document.createElement('td'),div=document.createElement('div');div.className='skeleton-cell';div.style.width=w[c];td.appendChild(div);tr.appendChild(td)}tbody.appendChild(tr)}}

async function fetchFranchiseeData(){
    try{
        const res=await fetch(`${BASE_URL}/api/v1/user/superFranchisee-fetch?_id=${_id}`,{method:'GET',headers:{'Authorization':`Bearer ${localStorage.getItem('token')}`,'Content-Type':'application/json'}});
        const data=await res.json();
        if(data.success){
            const sf=data.data;
            document.getElementById('franchisee-name').value=`${sf.fullName} - ${sf.username} - (${sf.state})`;
            const badge=document.getElementById('franchisee-badge');badge.style.display='flex';
            document.getElementById('franchisee-badge-text').textContent=`${sf.username} – ${sf.fullName}`;
        }
    }catch(err){console.error('fetchFranchiseeData:',err)}
}

// API sends testId/panelId/packageId as the ObjectId. My Price = the item's billing price,
// the franchisee's current price comes in childAssignedPrice (null = not assigned yet).
function normalize(arr,type){
    return(Array.isArray(arr)?arr:[]).map(item=>{
        const mongoId=item._id||item.testId||item.panelId||item.packageId;
        if(!mongoId)console.warn(`[normalize] Missing ID — type:${type}`,item);
        const isRoot=item.isChainRoot===true,own=toNum(item.ownPrice??item.basePrice)??0;
        // Floor from the server; below the lab admin it is never under your own price
        let min=item.chainMinPrice!==undefined?toNum(item.chainMinPrice):(isRoot?null:own);
        if(!isRoot&&(min===null||min<own))min=own;
        return{...item,_id:mongoId?String(mongoId):'',_type:type,
            _own:own,_isRoot:isRoot,_min:min,
            _downline:(Array.isArray(item.assigneeChildPrices)?item.assigneeChildPrices:[]).map(toNum).filter(n=>n!==null),
            _mrp:toNum(item.mrpPrice)??0,
            _saved:toNum(item.childAssignedPrice??item.assignedPriceToUser)};
    }).filter(item=>item._id);
}

async function fetchTestList(){
    showSkeletonRows(12);
    try{
        const[testRes,panelRes,pkgRes]=await Promise.all([
            fetch(`${BASE_URL}/api/v1/user/get-test?userId=${userId}&oldId=${_id}`,{method:'POST'}),
            fetch(`${BASE_URL}/api/v1/user/get-all-pannels?userId=${userId}&oldId=${_id}`,{method:'POST'}),
            fetch(`${BASE_URL}/api/v1/user/get-all-packages?userId=${userId}&oldId=${_id}`,{method:'POST'}),
        ]);
        if(!testRes.ok||!panelRes.ok||!pkgRes.ok)throw new Error('One or more API requests failed');
        const[testData,panelData,pkgData]=await Promise.all([testRes.json(),panelRes.json(),pkgRes.json()]);
        allData=[...normalize(testData,'test'),...normalize(panelData,'panel'),...normalize(pkgData,'package')];
        itemsByKey.clear();allData.forEach(item=>itemsByKey.set(keyOf(item),item));
        filteredData=[...allData];
        document.getElementById('totalCount').textContent=`${allData.length} items`;
        currentPage=1;renderTable();renderPagination();updateStats();setupSearch();setupChangePriceBtn();setupRowEditing();
    }catch(err){
        console.error('fetchTestList:',err);
        document.getElementById('test-list').innerHTML='';
        document.getElementById('noResults').style.display='flex';
        document.getElementById('noResultsMsg').textContent='Failed to load data. Please refresh.';
    }
}

function renderTable(){
    const tbody=document.getElementById('test-list'),noRes=document.getElementById('noResults'),pagBar=document.getElementById('paginationBar');
    tbody.innerHTML='';
    if(filteredData.length===0){
        noRes.style.display='flex';pagBar.style.display='none';
        const term=document.getElementById('searchTest').value.trim();
        document.getElementById('noResultsMsg').textContent=term?`No results for "${term}"`:'No data available.';
        return;
    }
    noRes.style.display='none';pagBar.style.display='flex';
    const start=(currentPage-1)*rowsPerPage,end=Math.min(start+rowsPerPage,filteredData.length),pageData=filteredData.slice(start,end);
    pageData.forEach((item,idx)=>{
        const displayId=item.testId||item.packageId||item.panelId||'';
        const typeTag=item._type==='test'?'':` <small class="item-type-tag">${item._type==='panel'?'Panel':'Package'}</small>`;
        const tr=document.createElement('tr');
        tr.dataset.key=keyOf(item);tr.dataset.mongoId=item._id;tr.dataset.type=item._type;
        tr.innerHTML=`
<td style="text-align:center;color:var(--text-muted);font-size:11px">${start+idx+1}</td>
<td class="test-id" style="font-family:'IBM Plex Mono',monospace;font-size:12px">${esc(displayId)}</td>
<td class="test-name">${esc(nameOf(item))}${typeTag}</td>
<td class="test-mrp">${item._mrp>0?money(item._mrp):'—'}</td>
<td class="my-price">${money(item._own)}</td>
<td class="commission-rate-cell"><input type="number" class="commission-rate" step="0.01" placeholder="—" aria-label="Rate %"></td>
<td class="assigned-price"></td>
<td class="current-price"></td>
<td class="final-price1"><input type="number" class="final-price-input" min="0" step="0.01" placeholder="—" aria-label="Final price"></td>`;
        tbody.appendChild(tr);
        paintRow(tr,item,null);
    });
    document.getElementById('pageFrom').textContent=start+1;
    document.getElementById('pageTo').textContent=end;
    document.getElementById('pageTotal').textContent=filteredData.length;
}

// Fill one row from its item (editing = the box the user is typing in, left as typed)
function paintRow(tr,item,editing){
    const st=rowState(item),rateInput=tr.querySelector('.commission-rate'),priceInput=tr.querySelector('.final-price-input');
    const raw=item._manualRaw,hasPrice=Number.isFinite(st.price);
    if(editing!=='rate'){const rate=hasPrice?rateFromPrice(item,st.price):null;rateInput.value=raw&&raw.field==='rate'?raw.text:(rate===null?'':String(rate));}
    if(editing!=='price')priceInput.value=raw&&raw.field==='price'?raw.text:(hasPrice?String(round2(st.price)):'');
    tr.querySelector('.assigned-price').textContent=hasPrice?money(st.price-item._own):'—';
    tr.querySelector('.current-price').innerHTML=item._saved===null?'<span class="na-badge">Not assigned</span>':money(item._saved);
    const cls={error:'input-error',warn:'input-warn',raise:'input-warn',ok:'input-ok'}[st.level];
    [rateInput,priceInput].forEach(input=>{input.classList.remove('input-error','input-warn','input-ok');if(cls)input.classList.add(cls);input.title=st.msg||'';});
    const manual=item._manualPrice!==undefined;
    tr.classList.toggle('manually-overridden',manual);
    tr.querySelector('.commission-rate-cell').classList.toggle('rate-override',manual);
    tr.classList.toggle('row-pending',st.pending);
}

// Rate(%) and Final Price stay in sync; an emptied box undoes that row's own change
function setupRowEditing(){
    const tbody=document.getElementById('test-list');
    const fieldOf=input=>input.classList.contains('commission-rate')?'rate':input.classList.contains('final-price-input')?'price':null;
    tbody.addEventListener('input',e=>{
        const field=fieldOf(e.target);if(!field)return;
        const tr=e.target.closest('tr'),item=itemsByKey.get(tr?.dataset.key);if(!item)return;
        const text=e.target.value.trim();
        item._serverError=undefined;
        if(text===''){item._manualPrice=undefined;item._manualRaw=undefined;}
        else{const n=parseFloat(text);item._manualPrice=Number.isFinite(n)?(field==='rate'?priceFromRate(item,n):round2(n)):NaN;item._manualRaw={field,text};}
        paintRow(tr,item,field);updateStats();
    });
    tbody.addEventListener('change',e=>{
        if(!fieldOf(e.target)||e.target.value.trim()!=='')return;
        const tr=e.target.closest('tr'),item=itemsByKey.get(tr?.dataset.key);
        if(item)paintRow(tr,item,null);
    });
}

function updateStats(){
    let assigned=0,pending=0,manual=0,errors=0;
    allData.forEach(item=>{
        if(item._saved!==null)assigned++;
        if(item._manualPrice!==undefined)manual++;
        if(isPending(item)){pending++;if(rowState(item).level==='error')errors++;}
    });
    if(!allData.some(item=>item._globalRate!==undefined))globalRate=null;
    document.getElementById('statsBar').style.display='flex';
    setText('statGlobalRate',globalRate===null?'—':globalRate);
    setText('statTotal',allData.length);
    setText('statAssigned',assigned);
    setText('statPending',pending);
    setText('statOverride',manual);
    setText('statErrors',errors);
    const errorBtn=document.getElementById('gotoErrorBtn');if(errorBtn)errorBtn.style.display=errors>0?'inline-flex':'none';
    const saveBtn=document.getElementById('saveBtn');
    if(saveBtn)saveBtn.innerHTML=`<i class="fas fa-save"></i> Save Changes${pending>0?` (${pending})`:''}`;
    return{assigned,pending,manual,errors};
}

function goToItem(item){
    let idx=filteredData.indexOf(item);
    if(idx===-1){document.getElementById('searchTest').value='';filteredData=[...allData];idx=filteredData.indexOf(item);}
    if(idx===-1)return;
    currentPage=Math.floor(idx/rowsPerPage)+1;renderTable();renderPagination();
    const row=[...document.querySelectorAll('#test-list tr')].find(tr=>tr.dataset.key===keyOf(item));
    if(!row)return;
    row.scrollIntoView({behavior:'smooth',block:'center'});
    row.querySelector('.final-price-input')?.focus();
}
const firstErrorItem=()=>allData.find(item=>isPending(item)&&rowState(item).level==='error');

function validateTriggerField(showFocus=false){
    const input=document.getElementById('trigger-price'),errDiv=document.getElementById('triggerError'),errMsg=document.getElementById('triggerErrorMsg');
    const rawVal=input.value.trim(),val=parseFloat(rawVal);
    input.classList.remove('field-error');errDiv.style.display='none';errDiv.classList.remove('warn');
    const showErr=msg=>{input.classList.add('field-error');errMsg.textContent=msg;errDiv.style.display='flex';if(showFocus)input.focus();return false;};
    if(rawVal==='')return showErr('Commission % khaali nahi chhod sakte');
    if(isNaN(val))return showErr('Sirf number daalen — jaise 10 ya 15.5');
    if(val<0)return showErr('Rate negative nahi ho sakta — kisi item ko kam price par dena ho to uski Final Price alag se daalein');
    if(val===0){errMsg.textContent='0% — franchisee ko billing price par hi milega';errDiv.style.display='flex';errDiv.classList.add('warn');}
    return true;
}

function setupChangePriceBtn(){
    document.getElementById('trigger-price').addEventListener('input',()=>validateTriggerField());
    document.getElementById('gotoErrorBtn')?.addEventListener('click',()=>{const item=firstErrorItem();if(item)goToItem(item);});
    document.getElementById('changePriceBtn').addEventListener('click',()=>{
        if(!validateTriggerField(true))return;
        const rate=parseFloat(document.getElementById('trigger-price').value.trim());
        // Applies to every item on every page and replaces earlier row edits
        globalRate=rate;
        allData.forEach(item=>{item._globalRate=rate;item._manualPrice=undefined;item._manualRaw=undefined;item._serverError=undefined;});
        renderTable();
        const stats=updateStats();
        const btn=document.getElementById('changePriceBtn'),orig=btn.innerHTML;
        btn.innerHTML='<i class="fas fa-check"></i> Applied!';btn.style.background='#16a34a';
        setTimeout(()=>{btn.innerHTML=orig;btn.style.background=''},2000);
        if(stats.errors>0)showToast(`${rate}% applied to ${allData.length} items — ${stats.errors} item(s) MRP se upar ja rahe hain (laal rows)`,'warn');
        else showToast(`${rate}% applied to all ${allData.length} items — ab Save karein`);
    });
}

function setupSearch(){
    document.getElementById('searchTest').addEventListener('input',function(){
        const term=this.value.toLowerCase().trim();
        filteredData=term===''?[...allData]:allData.filter(t=>{
            const id=String(t.testId||t.packageId||t.panelId||'').toLowerCase();
            const name=nameOf(t).toLowerCase();
            return id.includes(term)||name.includes(term);
        });
        currentPage=1;renderTable();renderPagination();
    });
    document.getElementById('rowsPerPage').addEventListener('change',function(){rowsPerPage=parseInt(this.value);currentPage=1;renderTable();renderPagination();});
}

function renderPagination(){
    const totalPages=Math.ceil(filteredData.length/rowsPerPage),ctrl=document.getElementById('pageControls');
    ctrl.innerHTML='';if(totalPages<=1)return;
    const mkBtn=(label,page,disabled=false,active=false)=>{
        const btn=document.createElement('button');btn.className='page-btn'+(active?' active':'');
        btn.innerHTML=label;btn.disabled=disabled;
        btn.addEventListener('click',()=>{currentPage=page;renderTable();renderPagination();});return btn;
    };
    ctrl.appendChild(mkBtn('<i class="fas fa-chevron-left"></i>',currentPage-1,currentPage===1));
    const delta=2;let last=null;
    for(let p=1;p<=totalPages;p++){
        const inRange=p===1||p===totalPages||(p>=currentPage-delta&&p<=currentPage+delta);
        if(!inRange){if(last!==null&&last!=='…'){const ell=document.createElement('span');ell.textContent='…';ell.style.cssText='padding:0 6px;color:var(--text-muted);font-size:13px;align-self:center';ctrl.appendChild(ell);last='…';}continue;}
        ctrl.appendChild(mkBtn(p,p,false,p===currentPage));last=p;
    }
    ctrl.appendChild(mkBtn('<i class="fas fa-chevron-right"></i>',currentPage+1,currentPage===totalPages));
}

const listItems=(rows,max=8)=>rows.slice(0,max).map(r=>`• ${nameOf(r.item)} — ${String(r.msg||'').replace(/^(❌|⚠️)\s*/u,'')}`).join('\n')+(rows.length>max?`\n… aur ${rows.length-max}`:'');

document.getElementById('saveBtn').addEventListener('click',async function(){
    const pending=allData.filter(isPending);
    if(pending.length===0){showToast('Koi badlav nahi hai — Rate(%) / Final Price badlein ya "Apply to All" use karein','warn');return;}
    const valid=[],invalid=[];
    pending.forEach(item=>{const st=rowState(item);(st.level==='error'?invalid:valid).push({item,price:st.price,msg:st.msg,level:st.level});});
    if(valid.length===0){
        alert(`⚠️ Badle gaye sabhi ${invalid.length} item(s) mein galat price hai:\n${listItems(invalid)}\n\nPehle inhe theek karein (laal rows).`);
        goToItem(invalid[0].item);return;
    }
    const newCount=valid.filter(r=>r.item._saved===null).length;
    const belowBilling=valid.filter(r=>r.level==='warn');
    const raising=valid.filter(r=>downlineBelow(r.item,r.price).count>0);
    let msg=`${valid.length} item(s) ki price save hogi:\n• ${newCount} naye assign honge\n• ${valid.length-newCount} ki price update hogi`;
    if(belowBilling.length>0)msg+=`\n\nℹ️ ${belowBilling.length} item(s) billing price se kam par diye ja rahe hain:\n${listItems(belowBilling,5)}`;
    if(raising.length>0)msg+=`\n\n⬆️ ${raising.length} item(s) par is franchisee ke apne users nayi price se kam de rahe hain — unki price bhi nayi price ke barabar ho jayegi (taaki franchisee ko nuksaan na ho):\n${listItems(raising.map(r=>({...r,msg:checkPrice(r.item,r.price).msg})),5)}`;
    if(invalid.length>0)msg+=`\n\n⚠️ ${invalid.length} item(s) mein galat price hai — ye SAVE NAHI honge:\n${listItems(invalid)}`;
    if(!confirm(`${msg}\n\nSave karein?`)){if(invalid.length>0)goToItem(invalid[0].item);return;}
    const items=valid.map(({item,price})=>({
        type:item._type,testId:item._id,testName:nameOf(item),
        price:round2(price),
        commissionRate:item._own>0?Number(((price-item._own)/item._own).toFixed(6)):0,
        finalPrice:item._mrp,franchiseeId:_id,assignedBy:userId,
    }));
    showLoader(`Saving ${items.length} items…`);document.getElementById('saveStatus').textContent='';
    try{await sendDataToBackend(items,valid,raising.length>0);}catch(err){showToast('Error saving. Please try again.','error');console.error(err);}finally{hideLoader();}
});

async function sendDataToBackend(items,rows,raiseChildren=false){
    const res=await fetch(`${BASE_URL}/api/v1/user/assign-prices`,{method:'PUT',headers:{'Content-Type':'application/json','Authorization':`Bearer ${localStorage.getItem('token')}`},body:JSON.stringify({items,raiseChildren})});
    const data=await res.json().catch(()=>({}));
    if(!res.ok){showToast(data.message||'Save failed','error');return;}
    const failedList=Array.isArray(data.failedItems)?data.failedItems:[];
    const failedIds=new Set((Array.isArray(data.failedIds)?data.failedIds:failedList.map(f=>f.testId)).map(String));
    const reasons=new Map(failedList.map(f=>[String(f.testId),f.reason]));
    rows.forEach(({item,price})=>{
        if(failedIds.has(item._id)){item._serverError=reasons.get(item._id)||'Server ne ye price save nahi ki';return;}
        item._saved=round2(price);item.childAssignedPrice=item._saved;
        if(raiseChildren)item._downline=item._downline.map(p=>(p<item._saved?item._saved:p));
        item._manualPrice=undefined;item._manualRaw=undefined;item._globalRate=undefined;item._serverError=undefined;
    });
    renderTable();updateStats();
    const saved=data.savedCount??data.successCount??items.length;
    if(data.failedCount>0){
        const first=failedList[0];
        showToast(`${saved} saved, ${data.failedCount} skipped${first?` — ${first.testName||first.testId}: ${first.reason}`:''}`,'error');
        console.warn('[save] Skipped items:',failedList);
    }else showToast(`Saved! ${saved} item(s) updated ✓`,'success');
    document.getElementById('saveStatus').textContent=`Last saved: ${new Date().toLocaleTimeString()}`;
}

async function init(){
    showLoader('Loading franchisee data…');await fetchFranchiseeData();hideLoader();
    showLoader('Loading rate list…');await fetchTestList();hideLoader();
}
init();
})();
