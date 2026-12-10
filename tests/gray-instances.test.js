import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { compileController } from '../fixtures/station.js';
import {
  grayVisitNdjson,
  grayVisitRows,
  makeGrayStation,
  makePauseOnlyStation,
} from '../fixtures/gray.js';
import { inspectBundle, explain } from '../audit/inspection.js';
import { publishReport, readReport, verifyReport } from '../audit/report-file.js';
import { tracePoint } from '../audit/trace.js';
import { disputeView, parseVisits, reviewVisits } from '../station/visits.js';
import { parseManifest } from '../recorder/contract.js';

let work;
let executable;

before(async () => {
  work = await mkdtemp(join(tmpdir(), 'gray-instances-'));
  executable = compileController(join(work, 'controller'));
});

after(async () => {
  await rm(work, { recursive: true, force: true });
});

function cli(code, ...args) {
  const result = spawnSync(process.execPath, ['bin/station-audit.js', ...args], {
    encoding: 'utf8', timeout: 15000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, code, result.stderr);
  return code === 0 ? JSON.parse(result.stdout) : result.stderr;
}

async function grayBundle(label) {
  const directory = join(work, label);
  const built = await makeGrayStation(executable, directory);
  const report = await inspectBundle(directory);
  return { directory, built, report };
}

test('同一故障枪的两套实例各自持有生效回执，撞标识按实例命名空间解析', async () => {
  const { report } = await grayBundle('bundle');
  assert.equal(report.station, 'gray-dual-instance');
  assert.equal(report.instances.length, 2);
  assert.deepEqual(report.instances.map((i) => i.id), ['gray-pause', 'gray-free']);
  assert.equal(report.gateway.file, 'gateway-pause.ndjson');
  assert.equal(report.gateway.requests, 3);
  assert.equal(report.instances[1].gateway.requests, 2);
  // 报告封存校验通过即说明多实例结构与汇总自洽。
  const sealed = await publishReport(join(work, 'gray-report.json'), report);
  assert.match(sealed.sha256, /^[a-f0-9]{64}$/);
  await readReport(join(work, 'gray-report.json'), sealed.sha256);

  const pausedAt42 = explain(report, 'north-dc', 42, 'gray-pause');
  assert.equal(pausedAt42.classification, 'matched');
  assert.equal(pausedAt42.platform.status, 'offline');
  assert.equal(pausedAt42.platform.receipt.id, 'shared-1');
  assert.equal(pausedAt42.platform.receipt.offerLine, 3);
  assert.equal(pausedAt42.platform.receipt.ackLine, 4);

  const freeAt42 = explain(report, 'north-dc', 42, 'gray-free');
  assert.equal(freeAt42.classification, 'false-free');
  assert.equal(freeAt42.platform.status, 'free');
  assert.equal(freeAt42.platform.receipt.id, 'shared-1');
  assert.equal(freeAt42.platform.receipt.offerLine, 1);
  assert.equal(freeAt42.platform.receipt.ackLine, 2);

  const pausedAt32 = explain(report, 'north-dc', 32, 'gray-pause');
  assert.equal(pausedAt32.classification, 'false-free');
  assert.equal(pausedAt32.platform.receipt.id, 'pause-free');
  assert.throws(() => explain(report, 'north-dc', 42, 'gray-unknown'), /不属于这份报告/);
});

test('trace 按所选实例回查到各自网关的真实请求行、回执行与故障槽', async () => {
  const { report, directory } = await grayBundle('trace-bundle');
  const pauseTrace = await tracePoint(report, directory, 'north-dc', 42, 'gray-pause');
  assert.equal(pauseTrace.sources.gatewayFile, 'gateway-pause.ndjson');
  assert.equal(pauseTrace.sources.publication.offer.line, 3);
  assert.equal(pauseTrace.sources.publication.ack.line, 4);
  assert.equal(pauseTrace.sources.publication.offer.message.status, 'offline');

  const freeTrace = await tracePoint(report, directory, 'north-dc', 32, 'gray-free');
  assert.equal(freeTrace.sources.gatewayFile, 'gateway-free.ndjson');
  assert.equal(freeTrace.sources.frame.sequence, 5);
  assert.equal(freeTrace.sources.frame.fault, 44);
  assert.equal(freeTrace.sources.frame.slotOffset, 200);
  assert.equal(freeTrace.sources.publication.offer.line, 1);
  assert.equal(freeTrace.sources.publication.ack.line, 2);

  const reportPath = join(work, 'trace-gray-report.json');
  await cli(0, 'audit', directory, reportPath);
  const viaCli = cli(0, 'trace', reportPath, directory, 'north-dc', '42', 'gray-pause');
  assert.equal(viaCli.sources.publication.offer.message.id, 'shared-1');
  assert.match(cli(1, 'trace', reportPath, directory, 'north-dc', '42', 'ghost'),
    /不属于这份报告/);
});

test('单次行程复盘区分已证误报、正确暂停、截图、跨受众事实与迟到材料', async () => {
  const { report } = await grayBundle('visits-bundle');
  const input = parseVisits(grayVisitNdjson(true));
  assert.equal(input.visits.length, 9);
  assert.equal(input.retries, 1);
  const review = reviewVisits(report, input);

  assert.deepEqual(review.counts, {
    misdirected: 3,
    'correctly-restricted': 1,
    served: 1,
    undetermined: 3,
    'connector-mismatch': 1,
  });
  assert.deepEqual(review.findings, {
    'proven-false-display': 3,
    'proven-correct-restriction': 1,
    'proven-served': 1,
    'other-audience-only': 1,
    'materials-late': 1,
    'screenshot-unverifiable': 1,
    'connector-mismatch': 1,
  });

  const byId = new Map(review.results.map((row) => [row.id, row]));
  const switched = byId.get('fb-switch-b');
  assert.equal(switched.finding, 'proven-false-display');
  assert.equal(switched.reason, 'not-usable-at-selection');
  assert.equal(switched.instance, 'gray-free');
  assert.equal(switched.audience, '灰度实例B受众（仍展示空闲）');
  assert.equal(switched.crossInstanceSwitch, true);
  assert.equal(switched.arrivalSource.instance, 'gray-pause');
  assert.equal(switched.arrivalSource.status, 'offline');
  assert.equal(switched.arrivalSource.matchesEffectiveReceipt, true);
  assert.equal(switched.navigationProof.gatewayFile, 'gateway-free.ndjson');
  assert.equal(switched.navigationProof.receipt.id, 'shared-1');
  assert.equal(switched.navigationProof.site.state, 'blocked');
  assert.equal(switched.navigationProof.site.fault, 44);
  assert.equal(switched.navigationProof.site.evidence.sequence, 5);
  assert.equal(switched.navigationProof.site.evidence.offset, 200);

  assert.equal(byId.get('fb-switch-a').finding, 'proven-correct-restriction');
  assert.equal(byId.get('fb-switch-a').outcome, 'correctly-restricted');
  assert.equal(byId.get('fb-dup-a').navigationProof.receipt.id, 'pause-free');
  assert.equal(byId.get('fb-dup-b').navigationProof.receipt.id, 'shared-1');

  const cross = byId.get('fb-cross-audience');
  assert.equal(cross.finding, 'other-audience-only');
  assert.equal(cross.claim.state, 'not-effective-at-selection');
  assert.equal(cross.crossAudienceEvidence.length, 1);
  assert.deepEqual(
    [cross.crossAudienceEvidence[0].instance, cross.crossAudienceEvidence[0].receiptId,
      cross.crossAudienceEvidence[0].sameReceiptId],
    ['gray-free', 'shared-1', true]);

  assert.equal(byId.get('fb-screenshot').finding, 'screenshot-unverifiable');
  assert.equal(byId.get('fb-screenshot').claim.state, 'absent-in-instance');
  const late = byId.get('fb-late-party');
  assert.equal(late.finding, 'materials-late');
  assert.equal(late.instanceKnown, false);
  assert.equal(byId.get('fb-served').outcome, 'served');

  // 同一次跨实例行程只算一个确定误导行程；双平台各证一次时只产生一次去重。
  assert.deepEqual(review.dedup, {
    feedbackRows: 9,
    retryRows: 1,
    tripGroups: 7,
    crossInstanceTrips: 2,
    rowLevelMisdirected: 3,
    uniqueConfirmedMisdirectedTrips: 2,
    duplicateMisdirectedRows: 1,
  });
  const switchTrip = review.trips.find((trip) => trip.key === 'trip:trip-switch');
  assert.equal(switchTrip.verdict, 'confirmed-misdirection');
  assert.equal(switchTrip.crossInstance, true);
  assert.equal(switchTrip.audienceScope.length, 1);
  assert.equal(switchTrip.audienceScope[0].instance, 'gray-free');
  const dupTrip = review.trips.find((trip) => trip.key === 'trip:trip-dup');
  assert.equal(dupTrip.provenMisdirectionRows, 2);
  assert.equal(dupTrip.audienceScope.length, 2);

  const impact = new Map(review.audienceImpact.map((item) => [item.instance, item]));
  assert.equal(impact.get('gray-free').confirmedTrips, 2);
  assert.deepEqual(impact.get('gray-free').provenReceipts, ['shared-1']);
  assert.equal(impact.get('gray-free').statusExposureTicks['false-free'], 20);
  assert.equal(impact.get('gray-pause').confirmedTrips, 1);
  assert.deepEqual(impact.get('gray-pause').provenReceipts, ['pause-free']);
  assert.equal(impact.get('gray-pause').statusExposureTicks['false-free'], 9);

  const gun = review.guns.find((item) => item.port === 'north-dc');
  assert.equal(gun.confirmedMisdirectedTrips, 2);
  assert.deepEqual(gun.screenshotOnlyFeedback, ['fb-screenshot']);
  assert.deepEqual(gun.otherAudienceOnlyFeedback, ['fb-cross-audience']);
  assert.deepEqual(gun.materialsLateFeedback, ['fb-late-party']);

  const dispute = disputeView(review, 'fb-switch-b');
  assert.equal(dispute.trip.key, 'trip:trip-switch');
  assert.equal(dispute.gun.port, 'north-dc');
  assert.throws(() => disputeView(review, 'missing-id'), /不在导航和到场记录中/);
});

test('dispute 与 audience 命令通过同一处枪的反馈给出办理视图和受众归属', async () => {
  const { directory, report } = await grayBundle('cli-bundle');
  const reportPath = join(work, 'cli-gray-report.json');
  const written = cli(0, 'audit', directory, reportPath);
  assert.equal(cli(0, 'verify', reportPath, directory, written.sha256).replayed, true);
  const visitsPath = join(work, 'cli-gray-visits.ndjson');
  await writeFile(visitsPath, grayVisitNdjson(false));

  const dispute = cli(0, 'dispute', reportPath, visitsPath, 'fb-cross-audience');
  assert.equal(dispute.target.finding, 'other-audience-only');
  assert.equal(dispute.trip.verdict, 'unresolved');
  assert.equal(dispute.gun.port, 'north-dc');

  const singlePath = join(work, 'single-feedback.json');
  await writeFile(singlePath, `${JSON.stringify(grayVisitRows()[0], null, 2)}\n`);
  const single = cli(0, 'dispute', reportPath, singlePath);
  assert.equal(single.target.id, 'fb-switch-b');
  assert.equal(single.target.finding, 'proven-false-display');
  assert.equal(single.trip.key, 'trip:trip-switch');
  assert.equal(single.trip.verdict, 'confirmed-misdirection');
  assert.match(cli(1, 'dispute', reportPath, visitsPath), /必须提供反馈标识/);

  const audience = cli(0, 'audience', reportPath, visitsPath);
  assert.equal(audience.dedup.uniqueConfirmedMisdirectedTrips, 2);
  assert.equal(audience.audienceImpact[1].instance, 'gray-free');

  const statusOnly = cli(0, 'audience', reportPath);
  assert.equal(statusOnly.instances.length, 2);
  assert.match(statusOnly.note, /不能替代/);

  assert.match(cli(1, 'dispute', reportPath, visitsPath, 'nope'), /不在导航和到场记录中/);
});

test('一方受众材料迟到时，已获证的默认实例行程仍可独立复验', async () => {
  const directory = join(work, 'pause-only');
  await makePauseOnlyStation(executable, directory);
  const report = await inspectBundle(directory);
  assert.equal(report.instances.length, 1);
  assert.equal(report.instances[0].id, 'default');
  const reportPath = join(work, 'pause-only-report.json');
  const receipt = await publishReport(reportPath, report);
  assert.equal((await verifyReport(reportPath, directory, receipt.sha256)).replayed, true);

  const visits = parseVisits(Buffer.from([
    JSON.stringify({ id: 'a-proven', connector: 'dc', selectedPort: 'north-dc',
      seenReceipt: 'pause-free', selectedAt: 32, arrivedAt: 35 }),
    JSON.stringify({ id: 'b-late', instance: 'gray-free', connector: 'dc',
      selectedPort: 'north-dc', seenReceipt: 'shared-1', selectedAt: 32, arrivedAt: 35 }),
  ].join('\n') + '\n'));
  const review = reviewVisits(report, visits);
  const byId = new Map(review.results.map((row) => [row.id, row]));
  assert.equal(byId.get('a-proven').outcome, 'misdirected');
  assert.equal(byId.get('a-proven').finding, 'proven-false-display');
  assert.equal(byId.get('a-proven').navigationProof.gatewayFile, 'gateway.ndjson');
  assert.equal(byId.get('b-late').finding, 'materials-late');
  assert.equal(review.dedup.uniqueConfirmedMisdirectedTrips, 1);

  const traced = await tracePoint(report, directory, 'north-dc', 32);
  assert.equal(traced.sources.publication.offer.message.id, 'pause-free');
  assert.equal(traced.sources.gatewayFile, 'gateway.ndjson');
});

test('多实例声明拒绝与旧 gateway 并用、重复标识和非法受众', () => {
  const base = {
    schema: 1, station: 's', boot: 1,
    period: { from: 0, to: 10 },
    ports: [{ index: 1, id: 'p1', connector: 'dc', minimumAmps: 1 }],
    snapshots: [{ file: 's.bin', sha256: 'a'.repeat(64) }],
    policy: { maxSilence: 10, idleConfirm: 3, publicLifetime: 20 },
  };
  assert.throws(() => parseManifest({ ...base, gateway: { file: 'g.ndjson', sha256: 'b'.repeat(64) },
    instances: [{ id: 'a', audience: 'A', gateway: { file: 'ga.ndjson', sha256: 'c'.repeat(64) } }] }),
  /不能再同时声明顶层 gateway/);
  assert.throws(() => parseManifest({ ...base, instances: [
    { id: 'a', audience: 'A', gateway: { file: 'ga.ndjson', sha256: 'c'.repeat(64) } },
    { id: 'a', audience: 'A2', gateway: { file: 'gb.ndjson', sha256: 'd'.repeat(64) } }] }),
  /导航实例标识 a 重复/);
  assert.throws(() => parseManifest({ ...base, instances: [
    { id: 'a', audience: '', gateway: { file: 'ga.ndjson', sha256: 'c'.repeat(64) } }] }),
  /受众范围标识无效/);
  const parsed = parseManifest({ ...base, instances: [
    { id: 'gray-a', audience: '受众甲', gateway: { file: 'ga.ndjson', sha256: 'c'.repeat(64) } }] });
  assert.equal(parsed.instances[0].id, 'gray-a');
});

test('等价别名（gateways、channel、trip 别名、CLI 短命令）不改变复盘结论', async () => {
  const { readFile, writeFile: write } = await import('node:fs/promises');
  const directory = join(work, 'alias-bundle');
  await makeGrayStation(executable, directory);
  // 用 gateways + entry.instance/label 别名重写声明并重新审计。
  const manifestPath = join(directory, 'manifest.json');
  const raw = JSON.parse(await readFile(manifestPath, 'utf8'));
  raw.gateways = raw.instances.map((entry) => ({
    instance: entry.id, label: entry.audience, gateway: entry.gateway,
  }));
  delete raw.instances;
  await write(manifestPath, JSON.stringify(raw));
  const report = await inspectBundle(directory);
  assert.deepEqual(report.instances.map((i) => i.id), ['gray-pause', 'gray-free']);
  assert.equal(report.instances[1].audience, '灰度实例B受众（仍展示空闲）');

  const aliasRows = Buffer.from([
    JSON.stringify({ id: 'alias-1', channel: 'gray-free', navigationId: 'trip-alias',
      connector: 'dc', selectedPort: 'north-dc', seenReceipt: 'shared-1', selectedAt: 32, arrivedAt: 35 }),
    JSON.stringify({ id: 'alias-2', channel: 'gray-pause', navigationId: 'trip-alias',
      connector: 'dc', selectedPort: 'north-dc', seenReceipt: 'pause-free', selectedAt: 32, arrivedAt: 35 }),
  ].join('\n') + '\n');
  const input = parseVisits(aliasRows);
  assert.equal(input.visits[0].instance, 'gray-free');
  assert.equal(input.visits[0].tripId, 'trip-alias');
  const review = reviewVisits(report, input);
  assert.equal(review.dedup.uniqueConfirmedMisdirectedTrips, 1);
  assert.equal(review.dedup.duplicateMisdirectedRows, 1);

  const reportPath = join(work, 'alias-report.json');
  cli(0, 'audit', directory, reportPath);
  const rowsPath = join(work, 'alias-rows.ndjson');
  await write(rowsPath, aliasRows);
  const onePath = join(work, 'alias-one.json');
  await write(onePath, JSON.stringify(input.visits[0]));
  const viaFeedback = cli(0, 'feedback', reportPath, onePath);
  assert.equal(viaFeedback.target.id, 'alias-1');
  assert.equal(viaFeedback.trip.verdict, 'confirmed-misdirection');
  const impact = cli(0, 'impact', reportPath, rowsPath);
  assert.equal(impact.dedup.uniqueConfirmedMisdirectedTrips, 1);
  assert.equal(impact.audienceImpact.length, 2);
});
