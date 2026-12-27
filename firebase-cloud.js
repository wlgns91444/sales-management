import {initializeApp} from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js';
import {getAuth,signInWithEmailAndPassword,onAuthStateChanged,signOut,setPersistence,browserSessionPersistence,browserLocalPersistence} from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js';
import {getFirestore,doc,getDocFromServer,onSnapshot,runTransaction,serverTimestamp} from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js';

const config = {
 apiKey:"AIzaSyB4ReITn-y7guv4KyP6jcKGInElAuHOG-8",
 authDomain:"sales-management-7a247.firebaseapp.com",
 projectId:"sales-management-7a247",
 storageBucket:"sales-management-7a247.firebasestorage.app",
 messagingSenderId:"51610478037",
 appId:"1:51610478037:web:a5a8a2e2c0248af2ab095c"
};
export const allowedUid='egl7SZFeMweqqOilbGgbZZybiX82';
const app=initializeApp(config,'sales-management');
const auth=getAuth(app), db=getFirestore(app);
const head=doc(db,'salesManagement',allowedUid);
const ref=id=>doc(db,'salesManagement',allowedUid,'parts',id);
const validId=/^[A-Za-z][A-Za-z0-9_]*_[0-9]+$/;
const encoder=new TextEncoder();
export const watchAuth=fn=>onAuthStateChanged(auth,fn);
export async function login(email,password,keep){await setPersistence(auth,keep?browserLocalPersistence:browserSessionPersistence);await signInWithEmailAndPassword(auth,email,password);}
export const logout=()=>signOut(auth);
function checkAuth(){if(auth.currentUser?.uid!==allowedUid)throw new Error('허용되지 않은 사용자입니다.');}
function split(s){const parts=[];for(let i=0;i<s.length;){let end=Math.min(i+100000,s.length);if(end<s.length&&/[\uD800-\uDBFF]/.test(s[end-1]))end--;parts.push(s.slice(i,end));i=end;}return parts;}
function serialize(data){const parts={},manifest={};for(const [key,value] of Object.entries(data)){if(!/^[A-Za-z][A-Za-z0-9_]*$/.test(key))throw new Error('지원하지 않는 백업 항목: '+key);const chunks=split(JSON.stringify(value));manifest[key]=chunks.length;chunks.forEach((value,i)=>parts[key+'_'+i]=value);}return {parts,manifest};}
function validateMeta(meta){if(!Number.isSafeInteger(meta.revision)||meta.revision<1||!meta.manifest||Object.entries(meta.manifest).some(([k,n])=>!/^[A-Za-z][A-Za-z0-9_]*$/.test(k)||!Number.isSafeInteger(n)||n<1||n>10000))throw new Error('서버 데이터 구조가 잘못되었습니다.');}
export async function load(){
 checkAuth();
 for(let attempt=0;attempt<4;attempt++){
  const snap=await getDocFromServer(head);if(!snap.exists())return {data:null,revision:0,parts:{}};
  const meta=snap.data();validateMeta(meta);
  const ids=Object.entries(meta.manifest).flatMap(([k,n])=>Array.from({length:n},(_,i)=>k+'_'+i));
  const parts={};let missing=false;
  for(let i=0;i<ids.length;i+=30){await Promise.all(ids.slice(i,i+30).map(async id=>{const s=await getDocFromServer(ref(id));if(!s.exists()||typeof s.data().payload!=='string')missing=true;else parts[id]=s.data().payload;}));}
  const check=await getDocFromServer(head);if(!check.exists()||check.data().revision!==meta.revision)continue;
  if(missing)throw new Error('서버 데이터 일부가 누락되었습니다. 초기화하지 않고 중단합니다.');
  const data={};for(const [key,n] of Object.entries(meta.manifest))data[key]=JSON.parse(Array.from({length:n},(_,i)=>parts[key+'_'+i]).join(''));
  return {data,revision:meta.revision,parts,savedAt:meta.updatedAt?.toDate?.().toISOString()||null,summary:typeof meta.changeSummary==='string'?meta.changeSummary:''};
 }
 throw new Error('다른 기기에서 계속 저장 중입니다. 잠시 후 다시 시도하세요.');
}
export async function save(data,base,summary=''){
 checkAuth();
 const {parts,manifest}=serialize(data),old=base.parts||{};
 const changed=Object.entries(parts).filter(([id,v])=>old[id]!==v),removed=Object.keys(old).filter(id=>!(id in parts));
 if(changed.length+removed.length>400||changed.reduce((n,[,s])=>n+encoder.encode(s).length,0)>7_000_000)throw new Error('한 번에 변경한 데이터가 너무 큽니다. 백업을 보관하고 나누어 입력하세요.');
 const revision=base.revision+1;
 await runTransaction(db,async tx=>{
  const s=await tx.get(head),actual=s.exists()?s.data().revision:0;
  if(actual!==base.revision){const e=new Error('다른 기기에서 변경한 자료가 있습니다. 최신 자료를 확인하고 다시 입력하세요.');e.code='sales/conflict';throw e;}
  for(const [id,payload] of changed){if(!validId.test(id))throw new Error('잘못된 데이터 키');tx.set(ref(id),{payload});}
  for(const id of removed)tx.delete(ref(id));
  tx.set(head,{revision,manifest,updatedAt:serverTimestamp(),changeSummary:String(summary).slice(0,500)});
 });
 return {revision,parts,data,savedAt:new Date().toISOString(),summary:String(summary).slice(0,500)};
}
export function watchRevision(fn,error){checkAuth();return onSnapshot(head,{includeMetadataChanges:true},s=>{if(!s.metadata.fromCache&&!s.metadata.hasPendingWrites)fn(s.exists()?s.data().revision:0);},error);}
