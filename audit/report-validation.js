import { id, MAX_TICK, record, uint } from '../recorder/contract.js';
import { classifications, compare, connectorTotals, durations, handsetImpact, mismatchEpisodes } from './reconcile.js';

const SHA = /^[a-f0-9]{64}$/;
const REASONS = new Set([
  'port-absent', 'controller-fault', 'hardware-disabled', 'inconsistent-energy',
  'physical-use', 'self-test-pending', 'capacity-below-contract', 'confirmed-idle',
  'idle-not-yet-confirmed', 'before-first-observation', 'observation-expired', 'controller-gap',
]);

function assert(value, description) {
  if (!value) {
    throw new Error(`复盘报告校验失败：${description}`);
  }
}

function equal(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function hash(value) {
  return typeof value === 'string' && SHA.test(value);
}

function validateOrigin(origin, cursor) {
  if (origin === null) {
    return;
  }
  if (Object.hasOwn(origin, 'firstMissing')) {
    record(origin, ['firstMissing', 'lastMissing'], '缺采证据');
    uint(origin.firstMissing, 1, cursor, '缺采起始序号');
    uint(origin.lastMissing, origin.firstMissing, cursor, '缺采终止序号');
  } else {
    record(origin, ['sequence', 'file', 'offset', 'tick'], '控制器帧证据');
    uint(origin.sequence, 1, cursor, '帧序号');
    uint(origin.offset, 40, 2 * 1024 * 1024, '采集帧文件位置');
    uint(origin.tick, 0, MAX_TICK, '采集帧时钟');
    assert(typeof origin.file === 'string' && origin.file.length <= 80, '采集来件名称');
  }
}

function validateSite(site, coverage, from) {
  assert(site && ['available', 'occupied', 'blocked', 'unknown'].includes(site.state)
    && REASONS.has(site.reason), '枪口物理状态');
  validateOrigin(site.evidence, coverage.cursor);
  if (site.evidence?.file) {
    assert(site.evidence.tick <= from
      && coverage.snapshots.some(({ file }) => file === site.evidence.file), '状态生效前存在采集证据');
  }
  if (site.state === 'available') {
    assert(site.reason === 'confirmed-idle' && site.evidence && site.sinceEvidence, '空闲确认依据');
    validateOrigin(site.sinceEvidence, coverage.cursor);
    assert(site.sinceEvidence.tick <= site.evidence.tick, '空闲时段起点');
  }
}

function validateReceipt(platform, row, policy) {
  const { status, receipt } = platform;
  if (status === 'unknown') {
    assert(receipt === null, '无公开状态时有有效回执');
    return;
  }
  assert(['free', 'busy', 'offline'].includes(status) && receipt, '公开状态未知');
  id(receipt.id, '实际回执');
  uint(receipt.version, 1, MAX_TICK, '生效版本');
  uint(receipt.issued, 0, receipt.applied, '发布请求时刻');
  uint(receipt.applied, receipt.issued, row.from, '回执生效时刻');
  assert(receipt.expires === receipt.issued + policy.publicLifetime && receipt.expires >= row.to,
    '已过期的回执不能覆盖较晚区间');
  uint(receipt.sourceSequence, 1, 0x7ffffffe, '发布依据序号');
  if (receipt.offerLine !== null && receipt.offerLine !== undefined) {
    uint(receipt.offerLine, 1, 8192, '发布请求行号');
  }
  if (receipt.ackLine !== null && receipt.ackLine !== undefined) {
    uint(receipt.ackLine, 1, 8192, '回执行号');
  }
}

function validatePort(port, report) {
  record(port, ['index', 'id', 'connector', 'minimumAmps', 'durations', 'episodes', 'timeline'], '报告枪口');
  id(port.id, '报告枪口');
  uint(port.index, 1, 32, '枪口编号');
  uint(port.minimumAmps, 1, 1000, '最低服务电流');
  assert(['ac', 'dc'].includes(port.connector) && Array.isArray(port.timeline), '枪类或时间明细');
  let cursor = report.period.from;
  for (const row of port.timeline) {
    record(row, ['from', 'to', 'classification', 'effect', 'site', 'platform'], '复盘区间');
    assert(row.from === cursor && classifications.includes(row.classification), '区间连续性或结果类别');
    cursor = uint(row.to, cursor + 1, report.period.to, '区间结束');
    validateSite(row.site, report.coverage, row.from);
    validateReceipt(row.platform, row, report.policy);
    const classification = compare(row.site.state, row.platform.status);
    assert(row.classification === classification && row.effect === handsetImpact(classification),
      '现场、平台和影响分类互相矛盾');
  }
  assert(cursor === report.period.to, '报告中存在复盘空洞');
  assert(equal(port.durations, durations(port.timeline))
    && equal(port.episodes, mismatchEpisodes(port.timeline)), '汇总数值与明细不一致');
}

function validateCoverage(coverage, end) {
  record(coverage, ['cursor', 'captureTick', 'committed', 'duplicates', 'missing', 'gaps',
    'snapshots', 'unusableCopies'], '报告中的控制器覆盖');
  uint(coverage.cursor, 0, 0x7ffffffe, '覆盖游标');
  uint(coverage.captureTick, end, MAX_TICK, '截止快照时间');
  uint(coverage.committed, 0, coverage.cursor, '已提交帧数');
  uint(coverage.duplicates, 0, 32 * 4096, '重复帧数');
  assert(coverage.missing === coverage.cursor - coverage.committed
    && Array.isArray(coverage.gaps) && Array.isArray(coverage.unusableCopies)
    && Array.isArray(coverage.snapshots) && coverage.snapshots.length > 0
    && coverage.snapshots.length <= 32, '控制器覆盖不一致');
  let lastGap = 0;
  let lastUpper = 0;
  let missing = 0;
  for (const gap of coverage.gaps) {
    record(gap, ['first', 'last', 'from', 'until', 'previous'], '覆盖缺口');
    uint(gap.first, lastGap ? lastGap + 2 : 1, coverage.cursor, '缺采起序');
    uint(gap.last, gap.first, coverage.cursor, '缺采终序');
    uint(gap.from, lastUpper, coverage.captureTick, '缺采时间下界');
    assert(gap.previous === (gap.first > 1 ? gap.first - 1 : null), '缺采参考序号');
    if (gap.until === null) {
      assert(gap.last === coverage.cursor, '仅尾部缺采可缺少时间上界');
    } else {
      uint(gap.until, gap.from, coverage.captureTick, '缺采时间上界');
      assert(gap.last < coverage.cursor, '缺采后应有可见帧');
    }
    lastUpper = gap.until ?? gap.from;
    lastGap = gap.last;
    missing += gap.last - gap.first + 1;
  }
  assert(missing === coverage.missing, '缺采数与覆盖区间不一致');
  const files = new Set();
  let clock = 0;
  let sequence = 0;
  for (const snap of coverage.snapshots) {
    record(snap, ['file', 'cursor', 'captureTick', 'sha256'], '环快照标识');
    assert(hash(snap.sha256) && typeof snap.file === 'string' && !files.has(snap.file), '快照身份重复');
    files.add(snap.file);
    clock = uint(snap.captureTick, clock, coverage.captureTick, '快照时刻');
    sequence = uint(snap.cursor, sequence, coverage.cursor, '快照游标');
  }
  assert(clock === coverage.captureTick && sequence === coverage.cursor, '末次快照与覆盖不一致');
  for (const copy of coverage.unusableCopies) {
    record(copy, ['sequence', 'position', 'reason', 'file'], '不可采信的环槽副本');
    uint(copy.sequence, 1, coverage.cursor, '环槽序号');
    uint(copy.position, 40, 40 * 4096, '副本位置');
    assert(files.has(copy.file) && ['torn-slot', 'wrong-generation', 'slot-checksum', 'slot-domain']
      .includes(copy.reason), '环槽诊断与快照不符');
  }
}

function validateGateway(gateway) {
  record(gateway, ['file', 'sha256', 'requests', 'received', 'retries', 'rejected', 'ignored', 'pending'],
    '报告中的发布渠道');
  assert(typeof gateway.file === 'string' && gateway.file.length > 0 && gateway.file.length <= 80,
    '发布渠道来件名称');
  uint(gateway.requests, 0, 8192, '发布请求数');
  uint(gateway.received, 0, gateway.requests, '回执数');
  uint(gateway.retries, 0, 8192 - gateway.received - gateway.requests, '重试数');
  uint(gateway.rejected, 0, gateway.received, '拒绝回执数');
  uint(gateway.ignored, 0, gateway.received - gateway.rejected, '忽略回执数');
  assert(hash(gateway.sha256) && gateway.requests === gateway.received + gateway.pending,
    '发布回执数量不一致');
}

function validateReceiptIndex(index) {
  assert(Array.isArray(index) && index.length <= 16384, '实例回执索引');
  for (const entry of index) {
    assert(entry && typeof entry === 'object' && ['offer', 'ack'].includes(entry.kind),
      '回执索引条目类别');
    id(entry.id, '索引回执标识');
    uint(entry.line, 1, 8192, '索引原始行号');
    assert(typeof entry.effective === 'boolean', '索引生效标记');
    if (entry.kind === 'offer') {
      uint(entry.port, 1, 32, '索引枪口编号');
      uint(entry.version, 1, MAX_TICK, '索引发布版本');
      uint(entry.tick, 0, MAX_TICK, '索引请求时刻');
      assert(['free', 'busy', 'offline'].includes(entry.status), '索引公开状态');
      uint(entry.sourceSequence, 1, 0x7ffffffe, '索引依据序号');
    } else {
      uint(entry.tick, 0, MAX_TICK, '索引回执时刻');
      assert(['applied', 'rejected'].includes(entry.outcome), '索引回执结果');
    }
  }
}

function validateInstances(report) {
  const instances = report.instances;
  assert(Array.isArray(instances) && instances.length > 0 && instances.length <= 8, '导航实例列表');
  const ids = new Set();
  for (const instance of instances) {
    record(instance, ['id', 'audience', 'gateway', 'receiptIndex', 'connectorSummary', 'ports'],
      '报告中的导航实例');
    id(instance.id, '导航实例');
    assert(typeof instance.audience === 'string' && instance.audience.trim().length > 0
      && instance.audience.length <= 64, '导航受众范围');
    assert(!ids.has(instance.id), '导航实例身份重复');
    ids.add(instance.id);
    validateGateway(instance.gateway);
    validateReceiptIndex(instance.receiptIndex);
    assert(Array.isArray(instance.ports) && instance.ports.length === report.ports.length,
      '实例枪口数量');
    let index = 0;
    const portIds = new Set();
    for (const port of instance.ports) {
      validatePort(port, report);
      assert(port.index > index && !portIds.has(port.id), '实例枪口身份重复');
      index = port.index;
      portIds.add(port.id);
    }
    assert(equal(instance.connectorSummary, connectorTotals(instance.ports)),
      '实例接口归类汇总不一致');
  }
  assert(equal(instances[0].gateway, report.gateway) && equal(instances[0].ports, report.ports),
    '主实例与顶层渠道明细不一致');
}

export function validateReport(report) {
  record(report, ['schema', 'station', 'boot', 'period', 'policy', 'manifestSha256', 'coverage',
    'gateway', 'connectorSummary', 'ports', 'instances'], '复盘内容');
  assert(report.schema === 1 && hash(report.manifestSha256), '报告版本或来件摘要');
  id(report.station, '场站');
  uint(report.boot, 1, MAX_TICK, '报告启动代际');
  const { from, to } = report.period;
  uint(from, 0, MAX_TICK - 1, '报告起点');
  uint(to, from + 1, MAX_TICK, '报告终点');
  const { coverage, gateway, ports } = report;
  validateCoverage(coverage, to);
  validateGateway(gateway);
  assert(Array.isArray(ports) && ports.length > 0 && ports.length <= 32, '报告枪口数量');
  let index = 0;
  const identities = new Set();
  for (const port of ports) {
    validatePort(port, report);
    assert(port.index > index && !identities.has(port.id), '报告枪口身份重复');
    index = port.index;
    identities.add(port.id);
  }
  assert(equal(report.connectorSummary, connectorTotals(ports)), '接口类型归类汇总不一致');
  validateInstances(report);
}
