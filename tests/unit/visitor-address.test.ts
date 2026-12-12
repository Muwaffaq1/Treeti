import {readFile,readdir} from 'node:fs/promises';
import {expect,it,vi} from 'vitest';
import {GET} from '@/app/api/verify/[publicId]/route';

vi.mock('@/lib/database',()=>({database:()=>{throw new Error('No database in this test.');}}));
const verify=(headers:Record<string,string>)=>GET(new Request('http://127.0.0.1:3000/api/verify/TREETI-2026-001',{headers}),{params:Promise.resolve({publicId:'TREETI-2026-001'})});

it('still limits a visitor who sends a different x-forwarded-for each time, without blocking anyone else',async()=>{
  vi.stubEnv('UPSTASH_REDIS_REST_URL','');vi.stubEnv('SUPABASE_DB_URL','');
  const statuses:number[]=[];
  for(let i=0;i<31;i++)statuses.push((await verify({'cf-connecting-ip':'203.0.113.9','x-forwarded-for':`198.51.100.${i}`})).status);
  expect(statuses.slice(0,30)).not.toContain(429);
  expect(statuses[30]).toBe(429);
  expect((await verify({'cf-connecting-ip':'203.0.113.10'})).status).not.toBe(429);
  vi.unstubAllEnvs();
});

it('leaves no server code trusting x-forwarded-for',async()=>{
  const files=(await readdir('src',{recursive:true})).filter(f=>/\.tsx?$/.test(f));
  const trusting=[];
  for(const f of files)if((await readFile(`src/${f}`,'utf8')).includes("get('x-forwarded-for')"))trusting.push(f);
  expect(trusting).toEqual([]);
});
