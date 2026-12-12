import {readFile,readdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {afterAll,beforeAll,beforeEach,describe,expect,it,vi} from 'vitest';
import type {Database} from '@/lib/database';
import type {Actor} from '@/modules/agreements/types';
import {PostgresRepository} from '@/modules/agreements/repository';
import {GET,POST} from '@/app/api/[...path]/route';
import {input as agreementInput,people,terms} from '../helpers';

// One person must never reach another person's records, even when they know the record's ID.
// The real API routes run against an in-memory database; only the signed-in identity is simulated.
const state=vi.hoisted(()=>({db:null as unknown as Database,actor:null as unknown as Actor}));
vi.mock('next/headers',()=>({cookies:async()=>({get:()=>undefined})}));
vi.mock('@/lib/database',()=>({database:()=>state.db}));
vi.mock('@/lib/rate-limit',()=>({rateLimit:async()=>{}}));
vi.mock('@/lib/contact-delivery',()=>({emailDeliveryAvailable:()=>true,requireEmailDelivery:()=>{}}));
vi.mock('@/modules/trusted/alerts',()=>({sendTrustedAlerts:async()=>{}}));
vi.mock('@/lib/runtime',async()=>{
  const {PostgresRepository}=await import('@/modules/agreements/repository');
  return {getRuntime:async()=>({actor:state.actor,repo:new PostgresRepository(state.db),demo:false}),currentGrant:async()=>undefined};
});

const [lender,borrower,witness,,stranger]=people;
const origin='http://127.0.0.1:3000';
const SECRET='PRIVATE-MARKER';
let pg:PGlite;
const ids={agreement:'',version:'',publicId:'',debt:'',investment:'',trusted:'',joint:'',invitation:'',proof:randomUUID()};
const tables=['agreements','agreement_participants','agreement_versions','participant_approvals','witness_attestations','agreement_events','invitations','repayments','repayment_confirmations','debt_adjustments','adjustment_confirmations','settlement_confirmations','evidence_manifests','outbox_events','notifications','artifacts','personal_debts','personal_debt_payments','personal_debt_reminders','personal_debt_revisions','personal_investments','personal_investment_revisions','trusted_contacts','trusted_contact_events','investment_agreements','investment_agreement_people','investment_agreement_events','feedback','push_subscriptions'];

const call=async(actor:Actor,method:'GET'|'POST',path:string,body:unknown={})=>{
  state.actor=actor;
  const params={params:Promise.resolve({path:path.split('/')})},url=`${origin}/api/${path}`;
  const response=method==='GET'?await GET(new Request(url),params):await POST(new Request(url,{method,headers:{Origin:origin,'Content-Type':'application/json','Idempotency-Key':randomUUID()},body:JSON.stringify(body)}),params);
  const text=await response.text();
  return {status:response.status,text,data:(()=>{try{return JSON.parse(text);}catch{return null;}})()};
};
const ok=async(...args:Parameters<typeof call>)=>{const r=await call(...args);expect(r.status,`${args[1]} ${args[2]}: ${r.text}`).toBeLessThan(300);return r.data;};
const snapshot=async()=>JSON.stringify(await Promise.all(tables.map(async t=>[t,(await pg.query(`select * from public.${t} order by 1,2`)).rows])));
/** Runs one read as a browser connection holding this person's own sign-in. */
const rawRead=async(userId:string|null,table:string)=>pg.transaction(async tx=>{
  await tx.exec(`set local role ${userId?'authenticated':'anon'}`);
  await tx.query("select set_config('request.jwt.claim.sub',$1,true)",[userId??'']);
  return (await tx.query(`select * from public.${table}`)).rows;
}).catch((e:Error)=>{if(/permission denied/.test(e.message))return 'DENIED' as const;throw e;});

beforeAll(async()=>{
  vi.stubEnv('AHD_INVESTMENT_AGREEMENTS','true');
  pg=new PGlite();
  // Supabase grants browser roles table access by default, so mirror that and let the migrations take it away.
  await pg.exec(`create role anon;create role authenticated;create role service_role bypassrls;create schema auth;
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    grant usage on schema public,auth to anon,authenticated,service_role;
    alter default privileges in schema public grant all on tables to anon,authenticated,service_role;`);
  for(const file of (await readdir('supabase/migrations')).sort())if(!file.includes('storage'))await pg.exec(await readFile(`supabase/migrations/${file}`,'utf8'));
  const wrap=(c:{query:PGlite['query']}):Database=>({async query<T>(sql:string,params:unknown[]=[]){return (await c.query<T>(sql,params)).rows;},async transaction<T>(work:(tx:Database)=>Promise<T>){return pg.transaction(tx=>work(wrap(tx)));}});
  state.db=wrap(pg);

  // The lender's records, made through the same API a person uses.
  const repo=new PostgresRepository(state.db);
  const created=(await ok(lender,'POST','agreements',{...agreementInput,terms:{...terms,purpose:SECRET,requiredWitnesses:0}})).agreement;
  ids.agreement=created.id;ids.version=created.currentVersionId;ids.publicId=created.publicId;
  const sent=await repo.command(ids.agreement,{action:'agree-and-send',expectedVersionId:ids.version,affirmed:true,signature:lender.name} as never,lender,randomUUID());
  ids.invitation=sent.agreement.invitations[0].id;
  ids.debt=(await ok(lender,'POST','debts',{person:SECRET,currency:'NGN',amountMinor:'500000',date:'2026-10-01',note:SECRET})).debt.id;
  ids.investment=(await ok(lender,'POST','investments',{name:SECRET,currency:'NGN',amountMinor:'500000',date:'2026-10-01',note:SECRET})).investment.id;
  const invited=await ok(lender,'POST','trusted',{name:'Trusted Person',email:witness.contacts[0]});
  ids.trusted=invited.owned[0].id;
  await ok(witness,'POST',`trusted/accept/${invited.invitation.url.split('/').at(-1)}`);
  ids.joint=(await ok(lender,'POST','joint',{terms:{venture:SECRET,currency:'NGN',startDate:'2026-11-01'},me:{capitalMinor:'20000000'},partners:[{name:borrower.name,contact:borrower.contacts[0],capitalMinor:'10000000'}],signature:lender.name,affirmed:true})).agreement.id;
},60000);
afterAll(async()=>{vi.unstubAllEnvs();await pg?.close();});
beforeEach(()=>{vi.spyOn(console,'error').mockImplementation(()=>{});});

describe('an outsider who knows the record IDs',()=>{
  it('confirms the owner can see the records, so the refusals below mean something',async()=>{
    expect((await call(lender,'GET',`agreements/${ids.agreement}`)).text).toContain(SECRET);
    for(const path of ['debts','investments','joint',`joint/${ids.joint}`])expect((await call(lender,'GET',path)).text).toContain(SECRET);
  });

  it('sees nothing in any list',async()=>{
    expect((await ok(stranger,'GET','agreements')).agreements).toEqual([]);
    expect((await ok(stranger,'GET','debts')).debts).toEqual([]);
    expect((await ok(stranger,'GET','investments')).investments).toEqual([]);
    expect((await ok(stranger,'GET','joint')).agreements).toEqual([]);
    expect((await ok(stranger,'GET','trusted'))).toEqual({owned:[],trustedBy:[]});
    expect((await ok(stranger,'GET','pending-invitations')).invitations).toEqual([]);
    expect((await ok(stranger,'GET','notifications')).notices).toEqual([]);
  });

  it('is refused every private page, file and download',async()=>{
    const a=`agreements/${ids.agreement}`;
    for(const path of [a,`${a}/pdf`,`${a}/receipt`,`${a}/settlement`,`${a}/manifest`,`${a}/proof/${ids.proof}`,`debts/${ids.debt}/reminder/calendar`,`joint/${ids.joint}`,`joint/${ids.joint}/pdf`,`trusted/${ids.trusted}/records`,`trusted/${ids.trusted}/agreements/${ids.agreement}/pdf`]){
      const r=await call(stranger,'GET',path);
      expect([403,404],`${path} answered ${r.status}`).toContain(r.status);
      expect(r.text,path).not.toContain(SECRET);
    }
  });

  it('cannot change anything, with requests that would be valid for the owner',async()=>{
    const before=await snapshot(),a=`agreements/${ids.agreement}`,v={expectedVersionId:ids.version},signed={...v,affirmed:true,signature:stranger.name};
    const attempts:[string,unknown][]=[
      ...(['send','agree-and-send','approve','attest','finalize','settle','cancel','decline','decline-witness'] as const).map(action=>[`${a}/${action}`,{...signed,action,reason:'Outsider'}] as [string,unknown]),
      [`${a}/version`,{...v,action:'version',terms,reason:'Outsider'}],
      [`${a}/request-change`,{...v,action:'request-change',reason:'Outsider'}],
      [`${a}/invite-witness`,{...v,action:'invite-witness',name:stranger.name,contact:stranger.contacts[0]}],
      [`${a}/repayment`,{...v,action:'repayment',amountMinor:'100',date:'2026-10-08'}],
      [`${a}/forgiveness`,{...v,action:'forgiveness',amountMinor:'100',reason:'Outsider'}],
      [`${a}/proof`,{}],
      [`pending-invitations/${ids.invitation}/claim`,{}],
      [`debts/${ids.debt}/edit`,{person:'Changed',currency:'NGN',amountMinor:'1',date:'2026-10-01',note:'',expectedRevision:0}],
      [`debts/${ids.debt}/payments`,{amountMinor:'100',date:'2026-10-08',note:''}],
      [`debts/${ids.debt}/reminder`,{cancel:true}],
      [`investments/${ids.investment}`,{action:'archive',expectedRevision:0}],
      ...['sign','change','revise','decline','cancel','witness','finish','renew'].map(action=>[`joint/${ids.joint}/${action}`,{...signed}] as [string,unknown]),
      ...['renew','request','close','share','remove'].map(action=>[`trusted/${ids.trusted}/${action}`,{}] as [string,unknown]),
    ];
    for(const [path,body] of attempts){
      const r=await call(stranger,'POST',path,body);
      expect([403,404,410],`${path} answered ${r.status}: ${r.text}`).toContain(r.status);
      expect(r.text,path).not.toContain(SECRET);
    }
    expect(await snapshot()).toBe(before);
  });

  it('gets no rows from the database directly, signed in or signed out',async()=>{
    for(const table of tables)for(const who of [stranger.userId,null]){
      const rows=await rawRead(who,table);
      expect(rows==='DENIED'||rows.length===0,`${table} leaked to ${who?'a signed-in outsider':'a signed-out visitor'}`).toBe(true);
    }
  });

  it('leaves no table without row level security',async()=>{
    const open=(await pg.query<{relname:string}>("select relname from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r' and not c.relrowsecurity")).rows;
    expect(open).toEqual([]);
  });
});

describe('people with some access get only their part',()=>{
  it('keeps the trusted contact out until the owner shares, and never lets them open access themselves',async()=>{
    const records=`trusted/${ids.trusted}/records`;
    expect((await call(witness,'GET',records)).status).toBe(403);
    expect((await call(witness,'POST',`trusted/${ids.trusted}/share`)).status).toBe(404);
    await ok(witness,'POST',`trusted/${ids.trusted}/request`);
    expect((await call(witness,'GET',records)).status).toBe(403);
    await ok(lender,'POST',`trusted/${ids.trusted}/share`);
    expect((await call(witness,'GET',records)).status).toBe(200);
    await ok(lender,'POST',`trusted/${ids.trusted}/close`);
    expect((await call(witness,'GET',records)).status).toBe(403);
  });

  it('gives nobody in an agreement the other person’s contact through a direct database read',async()=>{
    const shared=tables.slice(0,tables.indexOf('outbox_events')).concat('artifacts');
    for(const table of shared)for(const person of [lender,borrower])expect(await rawRead(person.userId,table),`${table} is readable by ${person.name}`).toBe('DENIED');
  });

  it('keeps the lender’s private debts and investments from the borrower, and hides contacts',async()=>{
    await ok(borrower,'POST',`pending-invitations/${ids.invitation}/claim`);
    const seen=await call(borrower,'GET',`agreements/${ids.agreement}`);
    expect(seen.status).toBe(200);
    expect(seen.data.agreement.participants.find((p:{role:string})=>p.role==='LENDER').contact).toBe('');
    expect((await ok(borrower,'GET','debts')).debts).toEqual([]);
    expect((await ok(borrower,'GET','investments')).investments).toEqual([]);
    expect((await call(borrower,'POST',`debts/${ids.debt}/payments`,{amountMinor:'100',date:'2026-10-08',note:''})).status).toBe(404);
  });
});
