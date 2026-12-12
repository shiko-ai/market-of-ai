import { strict as assert } from 'node:assert';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { engineeringStart } from './market-engineering-contract.js';
import { engineeringParticipantHost, participantWorkerDescriptor, participantWorkerSocket } from './market-engineering-worker.js';

test('the desktop start contract accepts the pinned judge of every engineering scenario', () => {
  const pin = { id:'group-templates/delivery-team', version:'1.0.0', commit:'a'.repeat(40) };
  for (const slug of ['review-branch','update-reminder','release-acceptance']) {
    const input = {pin,scenarioId:'scenarios/'+slug,scenarioCommit:pin.commit,judge:{...pin,id:'judges/'+slug+'-review'},requestId:'50da9b60-d68f-4392-a308-3ea902ba3714'};
    assert.ok(engineeringStart.safeParse(input).success);
    assert.equal(engineeringStart.safeParse({...input,judge:pin}).success,false);
  }
});

test('participant delegation is local, scoped to explicitly selected subjects and owned runs', async () => {
  const home = await mkdtemp(join(tmpdir(), 'eval-worker-'));
  const id = '50da9b60-d68f-4392-a308-3ea902ba3714';
  const directory = join(home, 'evaluation', 'engineering-runs', id);
  const local = async <T>() => 'local' as T;
  const token = '7'.repeat(64);
  const server = createServer((req,res) => {
    assert.equal(req.url, '/member/' + id);
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    res.end(JSON.stringify({value:'delegated'}));
  });
  try {
    assert.equal((await engineeringParticipantHost(home,directory,local,local)).runtime,local);
    await mkdir(directory,{recursive:true});
    await writeFile(participantWorkerDescriptor(home),JSON.stringify({token,subjects:['group-templates/team']}));
    await assert.rejects(engineeringParticipantHost(home,join(home,id),local,local));
    const write = (name: string) => writeFile(join(directory,'run.json'),JSON.stringify({run:{id,pin:{id:name}}}));
    await write('identity-templates/engineer');
    assert.equal((await engineeringParticipantHost(home,directory,local,local)).runtime,local);
    await write('group-templates/team');
    await new Promise<void>(done => server.listen(participantWorkerSocket(home),done));
    assert.equal(await (await engineeringParticipantHost(home,directory,local,local)).core('harnesses.list',{}),'delegated');
  } finally { server.close(); await rm(home,{recursive:true,force:true}); }
});
