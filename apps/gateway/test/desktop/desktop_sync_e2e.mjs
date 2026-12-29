import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const { chromium } = createRequire(path.resolve("packages/trilium-e2e/package.json"))("@playwright/test");
import { tmpdir } from "node:os";
import { Client } from "../helpers.ts";
const R=path.resolve("apps/gateway");
const dir=mkdtempSync(path.join(tmpdir(),"desktop-sync-")); console.log("dir",dir);
const PORT=18080, DP=18090, base=`http://127.0.0.1:${PORT}`, dbase=`http://127.0.0.1:${DP}`;
const PW="correct-horse-battery", t0=Date.now();
const log=(...a)=>console.log(((Date.now()-t0)/1000).toFixed(1)+"s",...a);
const ok=(c,w,x="")=>{ log(c?"PASS":"FAIL",w,c?"":x); if(!c) process.exitCode=1; };
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const until=async(f,ms=60000)=>{const e=Date.now()+ms;let v;while(Date.now()<e){try{v=await f();if(v)return v;}catch{}await sleep(300);}return v;};
const gw=spawn("node",["src/main.ts"],{cwd:R,env:{...process.env,PORT:String(PORT),HOST:"127.0.0.1",DATA_DIR:dir+"/data",MFA_POLICY:"optional",IDLE_MINUTES:"30"},stdio:["ignore","pipe","pipe"]});
let gwlog="";gw.stdout.on("data",d=>gwlog+=d);gw.stderr.on("data",d=>gwlog+=d);
const desk=spawn(process.env.DESKTOP_APP,["--remote-debugging-port=18091",...(process.env.DESKTOP_ARGS?.split(" ")??[])],{env:{...process.env,TRILIUM_DATA_DIR:dir+"/desk",TRILIUM_PORT:String(DP),TRILIUM_GENERAL_NOAUTHENTICATION:"true",TRILIUM_UPDATE_CHECK:"false"},stdio:["ignore","pipe","pipe"]});
let dlog="";desk.stdout.on("data",d=>dlog+=d);desk.stderr.on("data",d=>dlog+=d);
const api=(client)=>{let tok;return async(m,p,b,raw)=>{ if(!tok&&m!=="GET"){const j=await (await client.get("/bootstrap","application/json")).json();tok=j.csrfToken;}
  const r=await client.request("/api/"+p,{method:m,headers:{"content-type":"application/json","x-csrf-token":tok??"",accept:"application/json"},body:b===undefined?undefined:JSON.stringify(b)});
  const t=await r.text();let j;try{j=JSON.parse(t)}catch{j=t} return raw?{status:r.status,body:j}:(r.status<300?j:Promise.reject(new Error(`${m} ${p} ${r.status} ${t.slice(0,200)}`)));};};
const mk=async(a,parent,title,type,content,mime)=>(await a("POST",`notes/${parent}/children?target=into`,{title,type,content,...(mime&&{mime})})).note.noteId;
const text=async(a,id)=>(await a("GET",`notes/${id}/blob`)).content;
try{
  await until(async()=>(await fetch(base+"/plus/healthz")).ok);
  const o=new Client(base); await o.submit("/plus/setup","/plus/setup",{name:"Olivia",email:"o@example.org",password:PW,confirm:PW});
  const html=await(await o.submit("/plus/admin","/plus/admin/invites",{email:"b@example.org",role:"member"})).text();
  const inv=new URL(/<code class="link">([^<]+)/.exec(html)[1]).pathname; const b=new Client(base); await b.submit(inv,inv,{name:"Bob",password:PW,confirm:PW});
  await o.submit("/plus/account","/plus/account/scripts",{scripts:"1"});
  const O=api(o),B=api(b);
  const info=await O("GET","app-info"); log("server",info.appVersion,"sync",info.syncVersion);
  const n1=await mk(O,"root","From web","text","<p>hello from web</p>");
  const big="<p>"+"x1y2 ".repeat(60000)+"</p>"; const n2=await mk(O,"root","Big","text",big);
  // connection
  const page=await(await o.submit("/plus/account","/plus/account/sync",{name:"Laptop",current:PW})).text();
  const [address,password]=[...page.matchAll(/<code class="link">([^<]+)</g)].map(m=>m[1]); log("address",address.replace(/sync\/.*/,"sync/…"));
  let br; const pg=async()=>{ br??=await chromium.connectOverCDP("http://127.0.0.1:18091"); const ps=br.contexts().flatMap(c=>c.pages()).filter(p=>p.url().startsWith("trilium-app")); return ps[0]; };
  const D=async(m,p,b,raw)=>{ const page=await pg(); const out=await page.evaluate(async([m,p,b])=>{ const j=await (await fetch("/bootstrap")).json().catch(()=>({})); const r=await fetch("/api/"+p,{method:m,headers:{"content-type":"application/json","x-csrf-token":j.csrfToken??""},body:b===undefined?undefined:JSON.stringify(b)}); return {status:r.status,t:await r.text()}; },[m,p,b]); let j;try{j=JSON.parse(out.t)}catch{j=out.t} if(raw)return{status:out.status,body:j}; if(out.status>=300)throw new Error(`${m} ${p} ${out.status} ${out.t.slice(0,200)}`); return j; };
  const st=await until(async()=>await D("GET","setup/status"),90000); log(process.platform,process.arch); ok(st&&!st.isInitialized,"desktop waits for setup",JSON.stringify(st)+dlog.slice(-500));
  const setup=async(pw)=>D("POST","setup/sync-from-server",{syncServerHost:address,syncProxy:"",password:pw,totpToken:"",syncMaxBlobContentSize:0});
  const bad=await setup("nope"); ok(bad.result==="failure"&&/Incorrect password/.test(bad.error),"wrong setup password refused",JSON.stringify(bad));
  const P=await pg(); await P.getByText("Continue",{exact:true}).first().waitFor({timeout:30000}); await P.screenshot({path:tmpdir()+"/wiz0.png"}); log((await P.evaluate(()=>document.body.innerText)).slice(0,400).replace(/\n+/g," / "));
  for(const t of ["Continue","Connect to an existing server"]){ const l=P.getByText(t,{exact:true}).first(); if(await l.isVisible().catch(()=>false)) {await l.click(); await sleep(600);} }
  if(!await P.locator("input[type=password]").first().isVisible().catch(()=>false)){ await P.getByText("Next",{exact:true}).first().click().catch(()=>{}); await sleep(600);} await P.screenshot({path:tmpdir()+"/wiz1.png"});
  await P.locator('input[autocomplete="trilium-sync-server-host"]').fill(address,{timeout:5000}); await P.locator("input[type=password]").first().fill(password); await P.screenshot({path:tmpdir()+"/wiz2.png"}); await P.getByText("Finish setup",{exact:true}).first().click(); log("wizard finished");
  ok(await until(async()=>(await D("GET","setup/status")).isInitialized,90000),"first sync finished",JSON.stringify(await D("GET","sync/stats")));
  const sync=async()=>{const r=await D("POST","sync/now");return r;};
  ok((await until(async()=>(await text(D,n1)).includes("hello from web"))),"web note is on the desktop");
  ok(await until(async()=>(await text(D,n2))===await text(O,n2)&&(await text(D,n2)).length>250000),"large note is on the desktop");
  // desktop -> web
  await D("PUT",`notes/${n1}/data`,{content:"<p>edited on desktop</p>"});
  const n3=await mk(D,"root","From desktop","text",big.replace("x1y2","zzzz"));
  let r=await sync(); ok(r.success,"desktop sync succeeds",JSON.stringify(r));
  ok((await text(O,n1)).includes("edited on desktop"),"desktop edit reached the web");
  ok((await text(O,n3))===await text(D,n3)&&(await text(O,n3)).length>250000,"large desktop note reached the web");
  // address alone
  const raw=await fetch(address+"/api/sync/changed?instanceId=x&lastEntityChangeId=0"); ok(raw.status===401,"address alone reads nothing",raw.status+(await raw.text()).slice(0,100));
  const chk=await fetch(address+"/api/sync/check"); ok(chk.status===401,"address alone: check",chk.status);
  const seed2=await fetch(address+"/api/setup/sync-seed",{headers:{"trilium-cred":Buffer.from("dummy:"+password).toString("base64")}}); ok(seed2.status===401,"setup password ended",seed2.status);
  // scripts
  const evil=await mk(D,"root","Evil","code","const cp = api.require ? require('child_process') : null; return 'ran';","application/javascript;env=backend");
  const mild=await mk(D,"root","Mild","code","return 1 + 1;","application/javascript;env=backend");
  r=await sync(); ok(r.success,"sync scripts",JSON.stringify(r));
  const run=await O("POST",`script/run/${evil}`,undefined,true); ok(!JSON.stringify(run.body).includes('"ran"')&&/approv/i.test(JSON.stringify(run.body)),"suspicious synced script is held",JSON.stringify(run)); 
  const run2=await O("POST",`script/run/${mild}`,undefined,true); log("mild",JSON.stringify(run2));
  ok(run2.status===200&&JSON.stringify(run2.body).includes("2"),"harmless synced script runs");
  ok((await(await o.get("/plus/admin/scripts")).text()).includes("Evil"),"admin sees the held script");
  // collaboration
  const st0=await O("GET",`collaboration/notes/${n1}`); const bob=st0.people.find(p=>p.name==="Bob")??st0.people[0];
  const put=await O("PUT",`collaboration/notes/${n1}`,{members:[{id:bob.id,role:"read"}]},true); log("share",put.status,JSON.stringify(put.body).slice(0,300));
  const sid=put.body.share.id; await b.submit(`/plus/shared/${sid}`,`/plus/shared/${sid}`,{answer:"accept"});
  ok(await until(async()=>(await text(B,n1)).includes("edited on desktop")),"Bob has the shared note");
  await D("PUT",`notes/${n1}/data`,{content:"<p>desktop to Bob</p>"}); r=await sync(); ok(r.success,"sync shared edit",JSON.stringify(r));
  ok(await until(async()=>(await text(B,n1)).includes("desktop to Bob")),"desktop edit reached the other person");
  // Bob gets a write share, edits come to desktop
  const put2=await O("PUT",`collaboration/notes/${n1}`,{members:[{id:bob.id,role:"write"}]},true); log("write",put2.status);
  await until(async()=>(await B("GET",`collaboration/notes/${n1}`)).share.role==="write"); await sleep(1500);
  await B("PUT",`notes/${n1}/data`,{content:"<p>Bob wrote</p>"});
  ok(await until(async()=>(await text(O,n1)).includes("Bob wrote")),"owner has Bob's edit"); r=await sync();
  ok((await text(D,n1)).includes("Bob wrote"),"Bob's edit reached the desktop",JSON.stringify(r));
  // Bob's own note shared read-only with Olivia, changed on her desktop
  const bn=await mk(B,"root","Bob's","text","<p>original</p>"); const bs=await B("PUT",`collaboration/notes/${bn}`,{members:[{id:1,role:"read"}]}); 
  await o.submit(`/plus/shared/${bs.share.id}`,`/plus/shared/${bs.share.id}`,{answer:"accept"});
  await until(async()=>(await text(O,bn)).includes("original")); await sync(); ok((await text(D,bn)).includes("original"),"read-only shared note on desktop");
  await D("PUT",`notes/${bn}/data`,{content:"<p>tampered</p>"}); await sync(); await until(async()=>(await text(O,bn)).includes("original")); await sleep(2500); await sync();
  ok((await text(B,bn)).includes("original")&&(await text(O,bn)).includes("original")&&(await text(D,bn)).includes("original"),"read-only holds against a desktop edit",[await text(B,bn),await text(O,bn),await text(D,bn)].join("|"));
  // Bob's code
  const cn=await mk(O,"root","Shared script","code","return 'mine';","application/javascript;env=backend");
  const cs=await O("PUT",`collaboration/notes/${cn}`,{members:[{id:bob.id,role:"write"}]}); await b.submit(`/plus/shared/${cs.share.id}`,`/plus/shared/${cs.share.id}`,{answer:"accept"});
  await until(async()=>(await text(B,cn)).includes("mine")); await sleep(1500); await B("PUT",`notes/${cn}/data`,{content:"return 'bob';"});
  await until(async()=>(await text(O,cn)).includes("bob")); await sync();
  const f=await O("POST",`script/run/${cn}`,undefined,true); ok(!/"bob"/.test(JSON.stringify(f.body)),"another person's code is held on the server",JSON.stringify(f));
  // laundering: the same code touched on desktop
  await D("PUT",`notes/${cn}/data`,{content:"return 'bob' ;"}); await sync(); const f2=await O("POST",`script/run/${cn}`,undefined,true); ok(!/"bob"/.test(JSON.stringify(f2.body)),"still held after a pass through the desktop",JSON.stringify(f2));
  const dr=await D("POST",`script/run/${cn}`,undefined,true); log("same code on stock desktop with default settings:",dr.status,JSON.stringify(dr.body).slice(0,200));
  // disconnect, reconnect
  const acc=await(await o.get("/plus/account")).text(); const id=/account\/sync\/(\d+)\/disconnect/.exec(acc)[1]; log("page",/Laptop<\/td><td>([^<]*)/.exec(acc)[1]);
  await o.submit("/plus/account",`/plus/account/sync/${id}/disconnect`,{}); r=await sync(); ok(!r.success&&/not valid any more/.test(r.message),"disconnected desktop is refused",JSON.stringify(r)); log("message:",r.message);
  const p2=await(await o.submit("/plus/account","/plus/account/sync",{name:"Again",current:PW})).text(); const a2=/<code class="link">([^<]+)/.exec(p2)[1];
  await D("PUT","options",{syncServerHost:a2}); r=await sync(); ok(r.success,"new address alone reconnects a known desktop",JSON.stringify(r));
  const c=await D("GET","sync/check"); const c2=await O("GET","sync/check"); ok(JSON.stringify(c.entityHashes)===JSON.stringify(c2.entityHashes),"content hashes are equal");
  // stopped instance wakes up
  const sdata=readFileSync(dir+"/data/users/1/instance-console.log","utf8"); ok(!sdata.includes(address.split("/").pop()),"address is not in the server's log"); ok(!gwlog.includes(address.split("/").pop()),"nor the gateway's");
}catch(e){log("ERROR",e);process.exitCode=1;console.log(gwlog.slice(-1500),dlog.slice(-1500));}
finally{ try{desk.kill()}catch{} gw.kill("SIGTERM"); setTimeout(()=>{try{desk.kill("SIGKILL")}catch{} process.exit()},4000);}
