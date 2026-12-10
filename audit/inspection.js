import { uint, channelDeclarations, loadManifest } from '../recorder/contract.js';
import { readRecorder } from '../recorder/coverage.js';
import { readGateway } from '../gateway/receipts.js';
import { publicTimelines } from '../gateway/visibility.js';
import { replayStation } from '../station/service-state.js';
import {
  connectorTotals,
  durations,
  mismatchEpisodes,
  reconcile,
  seek,
} from './reconcile.js';

function shapePort(port, timeline) {
  return {
    ...port,
    durations: durations(timeline),
    episodes: mismatchEpisodes(timeline),
    timeline,
  };
}

async function buildChannel(root, declaration, manifest, origins, observed) {
  const gateway = await readGateway(root, manifest, origins, declaration.gateway);
  const visible = publicTimelines(gateway.publications, manifest.ports, manifest.period);
  const ports = [...manifest.ports]
    .sort((a, b) => a.index - b.index)
    .map((port) => shapePort(port, reconcile(observed.get(port.index), visible.get(port.index),
      manifest.period)));
  return {
    id: declaration.id,
    audience: declaration.audience,
    gateway: {
      file: gateway.file,
      sha256: gateway.sha256,
      ...gateway.diagnostics,
    },
    receiptIndex: gateway.index,
    connectorSummary: connectorTotals(ports),
    ports,
  };
}

function publicPort(port) {
  const { index, id, connector, minimumAmps, durations: totals, episodes, timeline } = port;
  return { index, id, connector, minimumAmps, durations: totals, episodes, timeline };
}

export async function inspectBundle(directory) {
  const { root, manifest, manifestHash } = await loadManifest(directory);
  const { events, coverage } = await readRecorder(root, manifest);
  const { origins, ports: observed } = replayStation(events, manifest);
  const instances = [];
  for (const declaration of channelDeclarations(manifest)) {
    instances.push(await buildChannel(root, declaration, manifest, origins, observed));
  }
  const primary = instances[0];
  return {
    schema: 1,
    station: manifest.station,
    boot: manifest.boot,
    period: manifest.period,
    policy: manifest.policy,
    manifestSha256: manifestHash,
    coverage,
    gateway: primary.gateway,
    connectorSummary: primary.connectorSummary,
    ports: primary.ports.map(publicPort),
    instances: instances.map((channel) => ({
      id: channel.id,
      audience: channel.audience,
      gateway: channel.gateway,
      receiptIndex: channel.receiptIndex,
      connectorSummary: channel.connectorSummary,
      ports: channel.ports.map(publicPort),
    })),
  };
}

export function resolveChannel(report, instanceId) {
  const instances = Array.isArray(report.instances) && report.instances.length
    ? report.instances
    : [{
      id: 'default',
      audience: '默认导航实例受众',
      gateway: report.gateway,
      receiptIndex: [],
      connectorSummary: report.connectorSummary,
      ports: report.ports,
    }];
  if (instanceId === undefined || instanceId === null) {
    return { channel: instances[0], instances };
  }
  const channel = instances.find((candidate) => candidate.id === instanceId);
  if (!channel) {
    throw new Error(`导航实例 ${instanceId} 不属于这份报告的已复盘材料`);
  }
  return { channel, instances };
}

export function explain(report, portId, tick, instanceId) {
  uint(tick, report.period.from, report.period.to - 1, '调查时点');
  const { channel } = resolveChannel(report, instanceId);
  const port = channel.ports.find((candidate) => candidate.id === portId);
  if (!port) {
    throw new Error('调查枪口不属于这份报告');
  }
  const interval = seek(port.timeline, tick);
  if (!interval) {
    throw new Error('报告未覆盖该调查时点');
  }
  return {
    station: report.station,
    instance: channel.id,
    audience: channel.audience,
    port: port.id,
    connector: port.connector,
    tick,
    ...interval,
  };
}
