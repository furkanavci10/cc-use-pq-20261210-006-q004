import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileIdentity, writeGateway, writeManifest } from './station.js';
import { sha256 } from '../recorder/contract.js';

// 实例 A（gray-pause）：故障枪在 t39 后被实际生效的 offline 回执覆盖（“已暂停”）。
// 注意它的 offline 回执与实例 B 的免费回执使用同一个标识 shared-1。
export function grayPauseRows() {
  return [
    { kind: 'offer', id: 'pause-free', port: 1, version: 1, tick: 21, status: 'free', sourceSequence: 3 },
    { kind: 'ack', id: 'pause-free', tick: 24, outcome: 'applied' },
    { kind: 'offer', id: 'shared-1', port: 1, version: 2, tick: 34, status: 'offline', sourceSequence: 5 },
    { kind: 'ack', id: 'shared-1', tick: 39, outcome: 'applied' },
    { kind: 'offer', id: 'pause-recover', port: 1, version: 3, tick: 72, status: 'free', sourceSequence: 8 },
    { kind: 'ack', id: 'pause-recover', tick: 74, outcome: 'applied' },
  ];
}

// 实例 B（gray-free）：同一把故障枪仍向自己的车主展示空闲；
// 它的首个生效免费回执同样叫 shared-1，且 t48 的续期请求依据是故障帧（status-mismatch）。
export function grayFreeRows() {
  return [
    { kind: 'offer', id: 'shared-1', port: 1, version: 1, tick: 21, status: 'free', sourceSequence: 3 },
    { kind: 'ack', id: 'shared-1', tick: 24, outcome: 'applied' },
    { kind: 'offer', id: 'free-renew', port: 1, version: 2, tick: 48, status: 'free', sourceSequence: 5 },
    { kind: 'ack', id: 'free-renew', tick: 50, outcome: 'applied' },
  ];
}

// 同一处枪的客服反馈集：跨实例切换、同行程双平台各证一次、撞标识、截图、迟到材料、可服务。
export function grayVisitRows() {
  return [
    {
      id: 'fb-switch-b', tripId: 'trip-switch', instance: 'gray-free', connector: 'dc',
      selectedPort: 'north-dc', seenReceipt: 'shared-1', selectedAt: 32, arrivedAt: 42,
      arrivalInstance: 'gray-pause', arrivalReceipt: 'shared-1',
    },
    {
      id: 'fb-switch-a', tripId: 'trip-switch', instance: 'gray-pause', connector: 'dc',
      selectedPort: 'north-dc', seenReceipt: 'shared-1', selectedAt: 40, arrivedAt: 43,
    },
    {
      id: 'fb-dup-a', tripId: 'trip-dup', instance: 'gray-pause', connector: 'dc',
      selectedPort: 'north-dc', seenReceipt: 'pause-free', selectedAt: 32, arrivedAt: 35,
    },
    {
      id: 'fb-dup-b', tripId: 'trip-dup', instance: 'gray-free', connector: 'dc',
      selectedPort: 'north-dc', seenReceipt: 'shared-1', selectedAt: 32, arrivedAt: 35,
    },
    {
      id: 'fb-cross-audience', tripId: 'trip-cross', instance: 'gray-pause', connector: 'dc',
      selectedPort: 'north-dc', seenReceipt: 'shared-1', selectedAt: 33, arrivedAt: 36,
    },
    {
      id: 'fb-late-party', instance: 'gray-coming', connector: 'dc',
      selectedPort: 'north-dc', seenReceipt: 'r-late', selectedAt: 32, arrivedAt: 35,
    },
    {
      id: 'fb-screenshot', instance: 'gray-free', connector: 'dc',
      selectedPort: 'north-dc', seenReceipt: 'photo-9f3a2c', selectedAt: 27, arrivedAt: 29,
    },
    {
      id: 'fb-served', instance: 'gray-pause', connector: 'dc',
      selectedPort: 'north-dc', seenReceipt: 'pause-recover', selectedAt: 82, arrivedAt: 85,
    },
    {
      id: 'fb-wrong-connector', instance: 'gray-free', connector: 'ac',
      selectedPort: 'north-dc', seenReceipt: 'shared-1', selectedAt: 32, arrivedAt: 35,
    },
  ];
}

export function grayVisitNdjson(withRetry = true) {
  const rows = grayVisitRows();
  if (withRetry) rows.push(rows[0]); // 完全相同的重复反馈只计重试
  return Buffer.from(rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

function runController(executable, directory, mode = 'fault') {
  const names = ['segment-early.bin', 'segment-retry.bin', 'segment-late.bin']
    .map((name) => join(directory, name));
  execFileSync(executable, [mode, ...names], { timeout: 5000 });
  return names;
}

async function writeNamedGateway(directory, filename, rows) {
  const path = join(directory, filename);
  const text = rows.map((row) => JSON.stringify(row)).join('\n');
  await writeFile(path, text ? text + '\n' : '');
  return { file: filename, sha256: sha256(Buffer.from(text ? text + '\n' : '')) };
}

async function snapshotIdentities(directory, names) {
  return Promise.all([names[0], names[2]].map((path) => fileIdentity(path)));
}

const GRAY_PORTS = [
  { index: 1, id: 'north-dc', connector: 'dc', minimumAmps: 40 },
  { index: 2, id: 'south-ac', connector: 'ac', minimumAmps: 16 },
];
const GRAY_POLICY = { maxSilence: 24, idleConfirm: 10, publicLifetime: 30 };
const GRAY_PERIOD = { from: 10, to: 90 };

// 完整双实例采集包：同一控制器环快照 + 两份带摘要的网关来件 + instances 声明。
export async function makeGrayStation(executable, directory) {
  await mkdir(directory, { recursive: true });
  const names = runController(executable, directory);
  const snapshots = await snapshotIdentities(directory, names);
  const pauseGateway = await writeNamedGateway(directory, 'gateway-pause.ndjson', grayPauseRows());
  const freeGateway = await writeNamedGateway(directory, 'gateway-free.ndjson', grayFreeRows());
  const manifest = {
    schema: 1,
    station: 'gray-dual-instance',
    boot: 17,
    period: GRAY_PERIOD,
    ports: GRAY_PORTS,
    snapshots,
    instances: [
      { id: 'gray-pause', audience: '灰度实例A受众（暂停展示）', gateway: pauseGateway },
      { id: 'gray-free', audience: '灰度实例B受众（仍展示空闲）', gateway: freeGateway },
    ],
    policy: GRAY_POLICY,
  };
  await writeManifest(directory, manifest);
  return { manifest, pauseGateway, freeGateway };
}

// 只有 A（暂停实例）材料、按旧形态顶层 gateway 声明的包：渠道 id=default。
export async function makePauseOnlyStation(executable, directory) {
  await mkdir(directory, { recursive: true });
  const names = runController(executable, directory);
  const snapshots = await snapshotIdentities(directory, names);
  const gateway = await writeGateway(directory, grayPauseRows());
  const manifest = {
    schema: 1,
    station: 'gray-pause-only',
    boot: 17,
    period: GRAY_PERIOD,
    ports: GRAY_PORTS,
    snapshots,
    gateway,
    policy: GRAY_POLICY,
  };
  await writeManifest(directory, manifest);
  return { manifest, gateway };
}

export function grayCli(...args) {
  const result = spawnSync(process.execPath, ['bin/station-audit.js', ...args], {
    encoding: 'utf8', timeout: 15000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

// 端到端叙事核对：双实例撞标识、行程去重、受众归属、截图/迟到分类、独立复验。
export async function runGrayChecks(work, executable) {
  const directory = join(work, 'gray-dual');
  await makeGrayStation(executable, directory);
  const reportPath = join(work, 'gray-report.json');
  const receipt = grayCli('audit', directory, reportPath);
  assert.equal(receipt.station, 'gray-dual-instance');
  assert.equal(receipt.ports, 2);

  const pauseAt42 = grayCli('explain', reportPath, 'north-dc', '42', 'gray-pause');
  assert.equal(pauseAt42.instance, 'gray-pause');
  assert.equal(pauseAt42.classification, 'matched');
  assert.equal(pauseAt42.platform.status, 'offline');
  assert.equal(pauseAt42.platform.receipt.id, 'shared-1');
  assert.equal(pauseAt42.platform.receipt.ackLine, 4);

  const freeAt42 = grayCli('explain', reportPath, 'north-dc', '42', 'gray-free');
  assert.equal(freeAt42.instance, 'gray-free');
  assert.equal(freeAt42.classification, 'false-free');
  assert.equal(freeAt42.platform.status, 'free');
  assert.equal(freeAt42.platform.receipt.id, 'shared-1');
  assert.equal(freeAt42.platform.receipt.offerLine, 1);

  const traced = grayCli('trace', reportPath, directory, 'north-dc', '42', 'gray-pause');
  assert.equal(traced.sources.publication.offer.message.id, 'shared-1');
  assert.equal(traced.sources.publication.offer.line, 3);
  assert.equal(traced.sources.publication.ack.line, 4);
  assert.equal(traced.sources.gatewayFile, 'gateway-pause.ndjson');
  const tracedFree = grayCli('trace', reportPath, directory, 'north-dc', '32', 'gray-free');
  assert.equal(tracedFree.sources.frame.fault, 44);
  assert.equal(tracedFree.sources.frame.slotOffset, 200);
  assert.equal(tracedFree.sources.publication.offer.line, 1);
  assert.equal(tracedFree.sources.publication.ack.line, 2);

  const visitsPath = join(work, 'gray-visits.ndjson');
  await writeFile(visitsPath, grayVisitNdjson(true));
  const review = grayCli('visits', reportPath, visitsPath);
  assert.deepEqual(review.counts, {
    misdirected: 3,
    'correctly-restricted': 1,
    served: 1,
    undetermined: 3,
    'connector-mismatch': 1,
  });
  assert.equal(review.retries, 1);
  assert.equal(review.dedup.rowLevelMisdirected, 3);
  assert.equal(review.dedup.uniqueConfirmedMisdirectedTrips, 2);
  assert.equal(review.dedup.duplicateMisdirectedRows, 1);
  assert.equal(review.dedup.crossInstanceTrips, 2);

  const byId = new Map(review.results.map((row) => [row.id, row]));
  assert.equal(byId.get('fb-switch-b').finding, 'proven-false-display');
  assert.equal(byId.get('fb-switch-b').instance, 'gray-free');
  assert.equal(byId.get('fb-switch-b').crossInstanceSwitch, true);
  assert.equal(byId.get('fb-switch-b').arrivalSource.instance, 'gray-pause');
  assert.equal(byId.get('fb-switch-b').arrivalSource.status, 'offline');
  assert.equal(byId.get('fb-switch-b').navigationProof.gatewayFile, 'gateway-free.ndjson');
  assert.equal(byId.get('fb-switch-b').navigationProof.receipt.offerLine, 1);
  assert.equal(byId.get('fb-switch-a').finding, 'proven-correct-restriction');
  assert.equal(byId.get('fb-switch-a').outcome, 'correctly-restricted');
  assert.equal(byId.get('fb-dup-a').finding, 'proven-false-display');
  assert.equal(byId.get('fb-dup-a').navigationProof.receipt.id, 'pause-free');
  assert.equal(byId.get('fb-dup-b').navigationProof.receipt.id, 'shared-1');
  assert.equal(byId.get('fb-cross-audience').finding, 'other-audience-only');
  assert.equal(byId.get('fb-cross-audience').crossAudienceEvidence[0].instance, 'gray-free');
  assert.equal(byId.get('fb-cross-audience').crossAudienceEvidence[0].sameReceiptId, true);
  assert.equal(byId.get('fb-screenshot').finding, 'screenshot-unverifiable');
  assert.equal(byId.get('fb-late-party').finding, 'materials-late');
  assert.equal(byId.get('fb-late-party').instanceKnown, false);
  assert.equal(byId.get('fb-served').outcome, 'served');

  const switchTrip = review.trips.find((trip) => trip.key === 'trip:trip-switch');
  assert.equal(switchTrip.crossInstance, true);
  assert.equal(switchTrip.verdict, 'confirmed-misdirection');
  assert.deepEqual(switchTrip.instances.sort(), ['gray-free', 'gray-pause']);
  assert.equal(switchTrip.audienceScope.length, 1);
  assert.equal(switchTrip.audienceScope[0].instance, 'gray-free');
  assert.equal(switchTrip.audienceScope[0].receiptId, 'shared-1');
  const dupTrip = review.trips.find((trip) => trip.key === 'trip:trip-dup');
  assert.equal(dupTrip.provenMisdirectionRows, 2);
  assert.deepEqual(dupTrip.audienceScope.map((s) => s.instance).sort(), ['gray-free', 'gray-pause']);

  const impact = new Map(review.audienceImpact.map((item) => [item.instance, item]));
  assert.equal(impact.get('gray-free').confirmedTrips, 2);
  assert.deepEqual(impact.get('gray-free').provenReceipts, ['shared-1']);
  assert.equal(impact.get('gray-free').statusExposureTicks['false-free'], 20);
  assert.equal(impact.get('gray-pause').confirmedTrips, 1);
  assert.deepEqual(impact.get('gray-pause').provenReceipts, ['pause-free']);
  assert.equal(impact.get('gray-pause').statusExposureTicks['false-free'], 9);
  assert.equal(impact.get('gray-pause').statusExposureTicks['hidden-free'], 4);

  const gun = review.guns.find((item) => item.port === 'north-dc');
  assert.equal(gun.confirmedMisdirectedTrips, 2);
  assert.deepEqual(gun.screenshotOnlyFeedback, ['fb-screenshot']);
  assert.deepEqual(gun.otherAudienceOnlyFeedback, ['fb-cross-audience']);
  assert.deepEqual(gun.materialsLateFeedback, ['fb-late-party']);
  assert.deepEqual(gun.audienceScope.map((s) => [s.instance, s.confirmedTrips]).sort(),
    [['gray-free', 2], ['gray-pause', 1]]);

  const dispute = grayCli('dispute', reportPath, visitsPath, 'fb-switch-a');
  assert.equal(dispute.target.id, 'fb-switch-a');
  assert.equal(dispute.trip.key, 'trip:trip-switch');
  assert.equal(dispute.trip.verdict, 'confirmed-misdirection');
  assert.equal(dispute.gun.port, 'north-dc');

  const audience = grayCli('audience', reportPath, visitsPath);
  assert.equal(audience.audienceImpact.length, 2);
  assert.equal(audience.dedup.uniqueConfirmedMisdirectedTrips, 2);
  const statusOnly = grayCli('audience', reportPath);
  assert.equal(statusOnly.instances.length, 2);
  assert.match(statusOnly.note, /不能替代/);

  assert.equal(grayCli('verify', reportPath, directory, receipt.sha256).replayed, true);

  // 一方受众材料迟到：只有 A 的旧形态包时，A 的已证行程仍可独立复验，B 反馈保持待核。
  const pauseOnlyDir = join(work, 'gray-pause-only');
  await makePauseOnlyStation(executable, pauseOnlyDir);
  const pauseReport = join(work, 'gray-pause-only-report.json');
  const pauseReceipt = grayCli('audit', pauseOnlyDir, pauseReport);
  const lateVisits = join(work, 'gray-late-visits.ndjson');
  await writeFile(lateVisits, Buffer.from([
    JSON.stringify({ id: 'late-a-proven', connector: 'dc', selectedPort: 'north-dc',
      seenReceipt: 'pause-free', selectedAt: 32, arrivedAt: 35 }),
    JSON.stringify({ id: 'late-b-missing', instance: 'gray-free', connector: 'dc',
      selectedPort: 'north-dc', seenReceipt: 'shared-1', selectedAt: 32, arrivedAt: 35 }),
  ].join('\n') + '\n'));
  const lateReview = grayCli('visits', pauseReport, lateVisits);
  const lateById = new Map(lateReview.results.map((row) => [row.id, row]));
  assert.equal(lateById.get('late-a-proven').outcome, 'misdirected');
  assert.equal(lateById.get('late-a-proven').finding, 'proven-false-display');
  assert.equal(lateById.get('late-a-proven').instance, 'default');
  assert.equal(lateById.get('late-b-missing').finding, 'materials-late');
  assert.equal(lateById.get('late-b-missing').outcome, 'undetermined');
  assert.equal(grayCli('verify', pauseReport, pauseOnlyDir, pauseReceipt.sha256).replayed, true);
  assert.equal(grayCli('trace', pauseReport, pauseOnlyDir, 'north-dc', '32')
    .sources.publication.offer.message.id, 'pause-free');

  return {
    dualReportSha: receipt.sha256,
    dedup: review.dedup,
    audienceImpact: review.audienceImpact.map((item) => ({
      instance: item.instance, audience: item.audience,
      confirmedTrips: item.confirmedTrips, provenReceipts: item.provenReceipts,
    })),
    pauseOnlyReportSha: pauseReceipt.sha256,
  };
}
