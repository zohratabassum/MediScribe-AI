import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server.js';

test('hospital management is tenant scoped, audited and excludes clinical data', async t => {
  const { app, db } = await createApp({ DB_PATH: ':memory:', DEMO_MODE: 'true' });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { server.close(); db.close(); });
  const api = 'http://127.0.0.1:' + server.address().port + '/api/';
  async function login(name) {
    const res = await fetch(api+'auth/login', {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({email:name+'@demo.mediscribe.local',password:'DemoPass@2026'})});
    assert.equal(res.status,200);
    const cookie = res.headers.get('set-cookie').split(';')[0];
    return (body, path = 'hospital') => fetch(api+path, {method: body ? 'POST':'GET',
      headers:{cookie,'Content-Type':'application/json'},body:JSON.stringify(body)});
  }
  const doctor = await login('dr.ananya');
  assert.equal((await doctor()).status,403);
  const admin = await login('admin.bengaluru');
  const other = await login('admin.janata');
  const before = await (await other()).json();
  const current = await (await admin()).json();
  const patient = {hospitalId:current.hospital.id,full_name:'Synthetic Registration',phone:'0000000000',
    date_of_birth:'2000-01-01',gender:'Unspecified', allergies:'Synthetic substance'};
  const route = 'consultations/patients';
  assert.equal((await admin(patient,route)).status,403);
  assert.equal((await doctor({...patient,hospitalId:'unrelated'},route)).status,403);
  const created = await doctor(patient,route);
  assert.equal(created.status,201);
  const { patient_code } = await created.json();
  const results = await doctor(undefined,route+'?hospitalId='+patient.hospitalId+'&query='+patient_code);
  assert.equal((await results.json()).patients[0].full_name,patient.full_name);
  assert.equal((await doctor(patient,route)).status,409);
  assert.deepEqual(Object.keys(current).sort(), ['activity','doctors','hospital']);
  const registration = current.doctors.find(d => d.affiliation_status === 'active').medical_reg_number;
  for (const action of ['revoke','activate']) {
    assert.equal((await admin({action,registration,hospital_id:before.hospital.id})).status,200);
    const state = await (await admin()).json();
    assert.equal(state.doctors.find(d => d.medical_reg_number === registration).affiliation_status,
      action === 'activate' ? 'active':'revoked');
    assert.deepEqual(await (await other()).json(), before);
    assert.ok(state.activity.some(a => a.action === 'hospital_'+action));
  }
});
