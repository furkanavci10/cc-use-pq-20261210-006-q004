import { id, json, MAX_TICK, uint, utf8 } from '../recorder/contract.js';
import { seek } from '../audit/reconcile.js';

const LIMIT = 4096;
const CONNECTORS = new Set(['ac', 'dc']);
const DEFAULT_INSTANCE = 'default';
const VISIT_KEYS = [
  'id', 'connector', 'selectedPort', 'seenReceipt', 'selectedAt', 'arrivedAt',
  'instance', 'channel', 'instanceId',
  'tripId', 'trip', 'navigationId', 'routeId',
  'arrivalInstance', 'arrivalChannel', 'arrivalReceipt',
];
const REQUIRED_KEYS = ['id', 'connector', 'selectedPort', 'seenReceipt', 'selectedAt', 'arrivedAt'];

function fromLine(line, number) {
  const raw = json(line, `到场记录第 ${number} 行`);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`到场记录第 ${number} 行必须是对象`);
  }
  for (const key of Object.keys(raw)) {
    if (!VISIT_KEYS.includes(key)) {
      throw new Error(`到场记录第 ${number} 行含未知字段 ${key}`);
    }
  }
  for (const key of REQUIRED_KEYS) {
    if (!Object.hasOwn(raw, key)) {
      throw new Error(`到场记录第 ${number} 行缺少字段 ${key}`);
    }
  }
  const value = { ...raw };
  if (value.instance === undefined) value.instance = raw.channel ?? raw.instanceId;
  if (value.tripId === undefined) value.tripId = raw.trip ?? raw.navigationId ?? raw.routeId;
  if (value.arrivalInstance === undefined) value.arrivalInstance = raw.arrivalChannel;
  id(value.id, '到场');
  id(value.selectedPort, '导航枪口');
  if (!CONNECTORS.has(value.connector)) {
    throw new Error('到场记录的需求接口未知');
  }
  if (value.seenReceipt !== null) {
    id(value.seenReceipt, '导航回执');
  }
  uint(value.selectedAt, 0, MAX_TICK, '导航选择时间');
  uint(value.arrivedAt, value.selectedAt, MAX_TICK, '车辆到场时间');
  if (value.instance !== undefined && value.instance !== null) {
    id(value.instance, '导航实例');
  }
  if (value.tripId !== undefined && value.tripId !== null) {
    id(value.tripId, '跨实例行程标识');
  }
  if (value.arrivalInstance !== undefined && value.arrivalInstance !== null) {
    id(value.arrivalInstance, '到场更新实例');
  }
  if (value.arrivalReceipt !== undefined && value.arrivalReceipt !== null) {
    id(value.arrivalReceipt, '到场更新回执');
  }
  // 归一化后丢弃别名键，保证重试比对与后续读取只看规范字段。
  for (const alias of ['channel', 'instanceId', 'trip', 'navigationId', 'routeId', 'arrivalChannel']) {
    delete value[alias];
  }
  if (value.instance === null) delete value.instance;
  if (value.tripId === null) delete value.tripId;
  if (value.arrivalInstance === null) delete value.arrivalInstance;
  return value;
}

export function parseVisits(bytes) {
  const rows = utf8(bytes, '导航和到场记录').split('\n');
  if (rows.at(-1) === '') rows.pop();
  if (rows.length > LIMIT) {
    throw new Error('到场记录数量超过单次复盘上限');
  }
  const records = new Map();
  let retries = 0;
  for (const [index, line] of rows.entries()) {
    const value = fromLine(line, index + 1);
    const previous = records.get(value.id);
    if (!previous) {
      records.set(value.id, value);
      continue;
    }
    if (Object.keys(value).some((key) => value[key] !== previous[key])) {
      throw new Error(`到场标识 ${value.id} 对应不同的行程事实`);
    }
    retries++;
  }
  return { visits: [...records.values()], retries };
}

// 客服办理单条争议时来件可能是单个 JSON 对象/数组，也可能是普通 NDJSON 日志。
export function parseFeedbackInput(bytes) {
  const text = utf8(bytes, '导航和到场记录');
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = undefined;
    }
    if (parsed !== undefined) {
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      if (!rows.length) {
        throw new Error('反馈记录为空');
      }
      return parseVisits(Buffer.from(rows.map((row) => JSON.stringify(row)).join('\n') + '\n'));
    }
  }
  return parseVisits(bytes);
}

function compact(row) {
  return row && {
    from: row.from,
    to: row.to,
    site: row.site.state,
    observation: row.site.evidence,
    reason: row.site.reason,
    platform: row.platform.status,
    receipt: row.platform.receipt?.id ?? null,
    classification: row.classification,
  };
}

function disqualifies(row) {
  return row.site.state === 'occupied' || row.site.state === 'blocked';
}

export function reportChannels(report) {
  if (Array.isArray(report.instances) && report.instances.length) {
    return report.instances;
  }
  return [{
    id: DEFAULT_INSTANCE,
    audience: '默认导航实例受众',
    gateway: report.gateway,
    receiptIndex: [],
    connectorSummary: report.connectorSummary,
    ports: report.ports,
  }];
}

function findReceiptInterval(channel, receiptId) {
  for (const port of channel.ports ?? []) {
    for (const row of port.timeline) {
      if (row.platform.receipt?.id === receiptId) return row;
    }
  }
  return null;
}

// 解释“用户声称看到的回执标识”在本实例材料中的可核实状态。
function diagnoseClaim(channel, claimed, first) {
  if (claimed === null) return { state: 'no-claim' };
  const index = channel.receiptIndex ?? [];
  const offers = index.filter((entry) => entry.kind === 'offer' && entry.id === claimed);
  const acks = index.filter((entry) => entry.kind === 'ack' && entry.id === claimed);
  if (offers.length > 0) {
    const offer = offers[0];
    const everEffective = findReceiptInterval(channel, claimed);
    if (everEffective) {
      return {
        state: 'not-effective-at-selection',
        offerLine: offer.line,
        offerTick: offer.tick,
        effectiveAtSelection: first?.platform.receipt?.id ?? null,
      };
    }
    const ack = acks[0];
    if (!ack) return { state: 'pending-ack', offerLine: offer.line };
    if (ack.outcome === 'rejected') {
      return { state: 'rejected', offerLine: offer.line, ackLine: ack.line };
    }
    return { state: 'applied-but-ignored', offerLine: offer.line, ackLine: ack.line };
  }
  return { state: 'absent-in-instance' };
}

function navigationProof(channel, interval) {
  const receipt = interval.platform.receipt;
  return {
    instance: channel.id,
    audience: channel.audience,
    gatewayFile: channel.gateway?.file ?? null,
    gatewaySha256: channel.gateway?.sha256 ?? null,
    receipt: receipt ? {
      id: receipt.id,
      version: receipt.version,
      issued: receipt.issued,
      applied: receipt.applied,
      expires: receipt.expires,
      sourceSequence: receipt.sourceSequence,
      sourceAssessment: receipt.sourceAssessment ?? null,
      offerLine: receipt.offerLine ?? null,
      ackLine: receipt.ackLine ?? null,
    } : null,
    site: {
      state: interval.site.state,
      reason: interval.site.reason,
      fault: interval.site.fault ?? null,
      evidence: interval.site.evidence ?? null,
    },
  };
}

function crossAudienceEvidence(channels, ownId, portId, tick, claimed) {
  const evidence = [];
  for (const channel of channels) {
    if (channel.id === ownId) continue;
    const port = channel.ports.find((candidate) => candidate.id === portId);
    if (!port) continue;
    const row = seek(port.timeline, tick);
    if (row?.classification === 'false-free' && row.platform.receipt) {
      evidence.push({
        instance: channel.id,
        audience: channel.audience,
        receiptId: row.platform.receipt.id,
        classification: row.classification,
        from: row.from,
        to: row.to,
        sameReceiptId: row.platform.receipt.id === claimed,
        offerLine: row.platform.receipt.offerLine ?? null,
        ackLine: row.platform.receipt.ackLine ?? null,
      });
    }
  }
  return evidence;
}

function arrivalSourceOf(visit, channels) {
  if (visit.arrivalInstance === undefined && visit.arrivalReceipt === undefined) return null;
  const instanceId = visit.arrivalInstance ?? visit.instance ?? DEFAULT_INSTANCE;
  const channel = channels.find((candidate) => candidate.id === instanceId) ?? null;
  const port = channel?.ports.find((candidate) => candidate.id === visit.selectedPort) ?? null;
  const row = port ? seek(port.timeline, visit.arrivedAt) : null;
  const claimed = visit.arrivalReceipt ?? null;
  return {
    instance: instanceId,
    audience: channel?.audience ?? null,
    available: Boolean(channel),
    receiptId: claimed ?? row?.platform.receipt?.id ?? null,
    status: row?.platform.status ?? null,
    matchesEffectiveReceipt: claimed === null ? true : row?.platform.receipt?.id === claimed,
    interval: compact(row),
  };
}

function classify(visit, channel, port, first, arrival) {
  if (!port) {
    return { outcome: 'undetermined', reason: 'unknown-port', finding: 'unknown-port', claim: { state: 'no-port' }, proof: null };
  }
  if (visit.connector !== port.connector) {
    return { outcome: 'connector-mismatch', reason: 'connector-mismatch', finding: 'connector-mismatch', claim: { state: 'connector' }, proof: null };
  }
  if (!channel) {
    return {
      outcome: 'undetermined', reason: 'instance-materials-unavailable', finding: 'materials-late',
      claim: { state: 'instance-missing' }, proof: null,
    };
  }
  if (!first || !arrival) {
    return { outcome: 'undetermined', reason: 'outside-audit-period', finding: 'outside-period', claim: { state: 'out-of-range' }, proof: null };
  }
  const claimed = visit.seenReceipt;
  const effective = first.platform.receipt ?? null;
  const claimMatches = claimed !== null && effective?.id === claimed;

  // 用户看到的是本实例实际生效的受限状态（暂停/忙碌）：核对它是否与现场一致。
  if (claimMatches && first.platform.status !== 'free') {
    const proof = navigationProof(channel, first);
    if (first.site.state === 'unknown' || arrival.site.state === 'unknown') {
      return { outcome: 'undetermined', reason: 'unproven-site-state', finding: 'site-evidence-unproven',
        claim: { state: 'effective' }, proof };
    }
    if (first.classification === 'matched') {
      return { outcome: 'correctly-restricted', reason: 'restriction-matches-site',
        finding: 'proven-correct-restriction', claim: { state: 'effective' }, proof };
    }
    return { outcome: 'wrong-restriction', reason: `display-${first.classification}`,
      finding: 'proven-wrong-restriction', claim: { state: 'effective' }, proof };
  }

  if (!(first.platform.status === 'free' && claimMatches)) {
    return {
      outcome: 'undetermined', reason: 'navigation-receipt-unverified',
      finding: 'receipt-not-effective', claim: diagnoseClaim(channel, claimed, first), proof: null,
    };
  }

  // 免费导航承诺已由本实例“实际生效且未过期”的回执证实。
  const proof = navigationProof(channel, first);
  if (first.site.state === 'unknown' || arrival.site.state === 'unknown') {
    return { outcome: 'undetermined', reason: 'unproven-site-state', finding: 'site-evidence-unproven',
      claim: { state: 'effective' }, proof };
  }
  if (!disqualifies(arrival)) {
    return { outcome: 'served', reason: 'port-usable-at-arrival', finding: 'proven-served',
      claim: { state: 'effective' }, proof };
  }
  if (disqualifies(first)) {
    return { outcome: 'misdirected', reason: 'not-usable-at-selection',
      finding: 'proven-false-display', claim: { state: 'effective' }, proof };
  }
  if (arrival.platform.status === 'free') {
    return { outcome: 'lost-en-route', reason: 'public-state-still-free',
      finding: 'en-route-loss', claim: { state: 'effective' }, proof };
  }
  return { outcome: 'lost-en-route', reason: 'public-state-already-corrected',
    finding: 'en-route-loss', claim: { state: 'effective' }, proof };
}

function fingerprint(visit) {
  return `fp:${visit.connector}|${visit.selectedPort}|${visit.selectedAt}|${visit.arrivedAt}`;
}

function tripVerdict(members) {
  const findings = new Set(members.map((member) => member.finding));
  if (findings.has('proven-false-display')) return 'confirmed-misdirection';
  if (findings.has('proven-served')) return 'served';
  if (findings.has('proven-correct-restriction')) return 'correctly-warned';
  if (findings.has('proven-wrong-restriction')) return 'wrong-restriction';
  if (findings.has('en-route-loss')) return 'en-route-loss';
  if (['unknown-port', 'connector-mismatch', 'outside-period'].some((f) => findings.has(f))) {
    return 'invalid-input';
  }
  return 'unresolved';
}

const FINDING_LABELS = [
  'proven-false-display', 'proven-correct-restriction', 'proven-wrong-restriction',
  'proven-served', 'en-route-loss', 'site-evidence-unproven', 'receipt-not-effective',
  'screenshot-unverifiable', 'other-audience-only', 'materials-late',
  'unknown-port', 'connector-mismatch', 'outside-period',
];

export function reviewVisits(report, input) {
  const channels = reportChannels(report);
  const primaryPorts = new Map(report.ports.map((port) => [port.id, port]));
  const totals = {};
  const results = input.visits.map((visit) => {
    const instanceId = visit.instance ?? DEFAULT_INSTANCE;
    const channel = channels.find((candidate) => candidate.id === instanceId) ?? null;
    const declaredPort = primaryPorts.get(visit.selectedPort) ?? null;
    const channelPort = channel?.ports.find((candidate) => candidate.id === visit.selectedPort) ?? null;
    const first = channelPort ? seek(channelPort.timeline, visit.selectedAt) : null;
    const last = channelPort ? seek(channelPort.timeline, visit.arrivedAt) : null;
    const verdict = classify(visit, channel, declaredPort, first, last);
    totals[verdict.outcome] = (totals[verdict.outcome] ?? 0) + 1;

    const crossEvidence = crossAudienceEvidence(channels, instanceId, visit.selectedPort,
      visit.selectedAt, visit.seenReceipt);
    let finding = verdict.finding;
    // 本实例无法证实，但同一回执标识在另一受众实例上构成已证误报：
    // 可靠影响属于别的受众，而不是这条反馈自己的平台。
    if (verdict.outcome === 'undetermined'
        && (finding === 'receipt-not-effective' || finding === 'site-evidence-unproven')) {
      if (crossEvidence.some((item) => item.sameReceiptId)) {
        finding = 'other-audience-only';
      } else if (verdict.claim.state === 'absent-in-instance') {
        finding = 'screenshot-unverifiable';
      }
    }
    if (finding === 'receipt-not-effective' && verdict.claim.state === 'absent-in-instance'
        && !crossEvidence.some((item) => item.sameReceiptId)) {
      finding = 'screenshot-unverifiable';
    }

    const arrivalSource = arrivalSourceOf(visit, channels);
    const switchInstance = visit.arrivalInstance !== undefined
      && visit.arrivalInstance !== (visit.instance ?? DEFAULT_INSTANCE);

    return {
      id: visit.id,
      port: visit.selectedPort,
      connector: visit.connector,
      selectedAt: visit.selectedAt,
      arrivedAt: visit.arrivedAt,
      instance: channel ? channel.id : instanceId,
      instanceKnown: Boolean(channel),
      audience: channel?.audience ?? null,
      tripId: visit.tripId ?? null,
      tripKey: visit.tripId ? `trip:${visit.tripId}` : fingerprint(visit),
      crossInstanceSwitch: Boolean(switchInstance && arrivalSource),
      outcome: verdict.outcome,
      reason: verdict.reason,
      finding,
      claim: verdict.claim,
      selected: compact(first),
      arrival: compact(last),
      navigationProof: verdict.proof,
      arrivalSource,
      crossAudienceEvidence: crossEvidence,
      alternatives: verdict.outcome === 'served'
        ? []
        : alternatives(visit, [...primaryPorts.values()], report, primaryPorts.get(visit.selectedPort)),
    };
  });

  // 按真实行程归组：显式 tripId 优先，否则用枪+选择/到场时刻指纹。
  const tripMap = new Map();
  for (const result of results) {
    let trip = tripMap.get(result.tripKey);
    if (!trip) {
      trip = {
        key: result.tripKey,
        tripId: result.tripId,
        port: result.port,
        connector: result.connector,
        selectedAt: result.selectedAt,
        arrivedAt: result.arrivedAt,
        memberIds: [],
        instanceIds: new Set(),
        switchSeen: false,
      };
      tripMap.set(result.tripKey, trip);
    }
    trip.memberIds.push(result.id);
    if (result.instanceKnown) trip.instanceIds.add(result.instance);
    if (result.crossInstanceSwitch) trip.switchSeen = true;
  }
  const trips = [...tripMap.values()].map((trip) => {
    const members = trip.memberIds.map((id) => results.find((result) => result.id === id));
    const scope = members
      .filter((member) => member.finding === 'proven-false-display' && member.navigationProof)
      .map((member) => ({
        instance: member.instance,
        audience: member.audience,
        feedbackId: member.id,
        receiptId: member.navigationProof.receipt?.id ?? null,
        gatewayFile: member.navigationProof.gatewayFile,
        gatewaySha256: member.navigationProof.gatewaySha256,
        offerLine: member.navigationProof.receipt?.offerLine ?? null,
        ackLine: member.navigationProof.receipt?.ackLine ?? null,
        siteState: member.navigationProof.site?.state ?? null,
        fault: member.navigationProof.site?.fault ?? null,
        evidenceSequence: member.navigationProof.site?.evidence?.sequence ?? null,
        evidenceOffset: member.navigationProof.site?.evidence?.offset ?? null,
      }));
    const verdict = tripVerdict(members);
    return {
      key: trip.key,
      tripId: trip.tripId,
      port: trip.port,
      connector: trip.connector,
      selectedAt: trip.selectedAt,
      arrivedAt: trip.arrivedAt,
      memberIds: trip.memberIds,
      instances: [...trip.instanceIds],
      crossInstance: trip.instanceIds.size > 1 || trip.switchSeen,
      verdict,
      confirmedMisdirection: verdict === 'confirmed-misdirection',
      provenMisdirectionRows: scope.length,
      audienceScope: scope,
      findings: FINDING_LABELS.reduce((acc, label) => {
        const count = members.filter((member) => member.finding === label).length;
        if (count) acc[label] = count;
        return acc;
      }, {}),
    };
  });

  const confirmedTrips = trips.filter((trip) => trip.confirmedMisdirection);
  const rowLevelMisdirected = totals.misdirected ?? 0;
  const duplicateMisdirectedRows = confirmedTrips.reduce(
    (sum, trip) => sum + Math.max(0, trip.provenMisdirectionRows - 1), 0);

  const audienceImpact = channels.map((channel) => {
    const memberResults = results.filter((result) => result.instance === channel.id);
    const scopedTrips = confirmedTrips.filter((trip) =>
      trip.audienceScope.some((scope) => scope.instance === channel.id));
    const receipts = [...new Set(scopedTrips.flatMap((trip) =>
      trip.audienceScope.filter((scope) => scope.instance === channel.id).map((scope) => scope.receiptId)))];
    const exposure = { 'false-free': 0, 'unconfirmed-free': 0, 'hidden-free': 0, 'wrong-restriction': 0 };
    for (const port of channel.ports ?? []) {
      for (const label of Object.keys(exposure)) {
        exposure[label] += port.durations?.[label] ?? 0;
      }
    }
    return {
      instance: channel.id,
      audience: channel.audience,
      gateway: {
        file: channel.gateway?.file ?? null,
        sha256: channel.gateway?.sha256 ?? null,
        requests: channel.gateway?.requests ?? null,
        received: channel.gateway?.received ?? null,
        rejected: channel.gateway?.rejected ?? null,
        ignored: channel.gateway?.ignored ?? null,
        pending: channel.gateway?.pending ?? null,
      },
      feedbackRows: memberResults.length,
      confirmedTrips: scopedTrips.length,
      provenReceipts: receipts,
      statusExposureTicks: exposure,
    };
  });

  const gunMap = new Map();
  for (const result of results) {
    let gun = gunMap.get(result.port);
    if (!gun) {
      gun = {
        port: result.port,
        connector: result.connector,
        feedbackRows: 0,
        tripKeys: new Set(),
        findingCounts: {},
        feedbackIds: [],
      };
      gunMap.set(result.port, gun);
    }
    gun.feedbackRows++;
    gun.tripKeys.add(result.tripKey);
    gun.feedbackIds.push(result.id);
    gun.findingCounts[result.finding] = (gun.findingCounts[result.finding] ?? 0) + 1;
  }
  const guns = [...gunMap.values()].map((gun) => {
    const gunTrips = trips.filter((trip) => trip.port === gun.port);
    const proven = gunTrips.filter((trip) => trip.confirmedMisdirection)
      .flatMap((trip) => trip.audienceScope.map((scope) => ({ tripKey: trip.key, ...scope })));
    return {
      port: gun.port,
      connector: primaryPorts.get(gun.port)?.connector ?? gun.connector,
      feedbackRows: gun.feedbackRows,
      uniqueTrips: gun.tripKeys.size,
      confirmedMisdirectedTrips: gunTrips.filter((trip) => trip.confirmedMisdirection).length,
      findings: gun.findingCounts,
      provenDisplays: proven,
      screenshotOnlyFeedback: results
        .filter((r) => r.port === gun.port && r.finding === 'screenshot-unverifiable').map((r) => r.id),
      otherAudienceOnlyFeedback: results
        .filter((r) => r.port === gun.port && r.finding === 'other-audience-only').map((r) => r.id),
      materialsLateFeedback: results
        .filter((r) => r.port === gun.port && r.finding === 'materials-late').map((r) => r.id),
      audienceScope: audienceImpact
        .map((impact) => ({
          instance: impact.instance,
          audience: impact.audience,
          confirmedTrips: gunTrips.filter((trip) => trip.confirmedMisdirection
            && trip.audienceScope.some((scope) => scope.instance === impact.instance)).length,
        }))
        .filter((scope) => scope.confirmedTrips > 0),
    };
  });

  const findingTotals = FINDING_LABELS.reduce((acc, label) => {
    const count = results.filter((result) => result.finding === label).length;
    if (count) acc[label] = count;
    return acc;
  }, {});

  return {
    station: report.station,
    period: report.period,
    instances: channels.map((channel) => ({
      id: channel.id,
      audience: channel.audience,
      gateway: audienceImpact.find((impact) => impact.instance === channel.id)?.gateway ?? null,
    })),
    counts: totals,
    findings: findingTotals,
    retries: input.retries,
    results,
    trips,
    dedup: {
      feedbackRows: results.length,
      retryRows: input.retries,
      tripGroups: trips.length,
      crossInstanceTrips: trips.filter((trip) => trip.crossInstance).length,
      rowLevelMisdirected,
      uniqueConfirmedMisdirectedTrips: confirmedTrips.length,
      duplicateMisdirectedRows,
    },
    audienceImpact,
    guns,
  };
}

export function disputeView(review, targetId) {
  const target = review.results.find((result) => result.id === targetId);
  if (!target) {
    throw new Error(`反馈标识 ${targetId} 不在导航和到场记录中`);
  }
  const trip = review.trips.find((candidate) => candidate.key === target.tripKey) ?? null;
  const gun = review.guns.find((candidate) => candidate.port === target.port) ?? null;
  return {
    station: review.station,
    period: review.period,
    target,
    trip,
    gun,
    audienceImpact: review.audienceImpact,
    dedup: review.dedup,
  };
}

function alternatives(visit, ports, report, selected) {
  if (visit.arrivedAt < report.period.from || visit.arrivedAt >= report.period.to) {
    return [];
  }
  return ports
    .filter(({ id, connector }) => id !== selected?.id && connector === visit.connector)
    .map((port) => ({ port: port.id, row: seek(port.timeline, visit.arrivedAt) }))
    .filter(({ row }) => row?.site.state === 'available')
    .map(({ port, row }) => ({
      port,
      visible: row.platform.status === 'free',
      observation: row.site.evidence,
    }));
}
