import { pathToFileURL } from 'node:url';
import { explain, inspectBundle } from '../audit/inspection.js';
import { publishReport, readReport, verifyReport } from '../audit/report-file.js';
import { qualityWindow } from '../audit/quality.js';
import { tracePoint } from '../audit/trace.js';
import { disputeView, parseFeedbackInput, reviewVisits } from '../station/visits.js';
import { MAX_GATEWAY, readLocal } from '../recorder/contract.js';

const HELP = [
  '充电枪可用性离线复盘（支持同一故障枪的多套灰度导航实例）',
  '  audit <采集包目录> <报告路径>',
  '  summary <采集包目录>',
  '  explain <报告路径> <枪口标识> <刻度> [导航实例]',
  '  trace <报告路径> <采集包目录> <枪口标识> <刻度> [导航实例]',
  '  verify <报告路径> <采集包目录> [预期摘要]',
  '  quality <报告路径> <ac|dc|all> <起点> <终点>',
  '  visits <报告路径> <导航和到场记录NDJSON路径>',
  '  dispute <报告路径> <反馈JSON或NDJSON路径> [反馈标识]',
  '  audience <报告路径> [导航和到场记录NDJSON路径]',
  '',
  '到场记录每行字段：id、connector、selectedPort、seenReceipt（可空）、selectedAt、arrivedAt；',
  '可选 instance（导航实例标识，缺省为主实例 default）、tripId（跨实例同一次行程的关联标识）、',
  'arrivalInstance 与 arrivalReceipt（切换实例后到场看到的更新来源）。',
].join('\n');

function ordinal(value) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('调查时点必须为非负整数刻度');
  }
  return Number(value);
}

async function loadVisitInput(visitsPath) {
  return parseFeedbackInput(await readLocal(visitsPath, MAX_GATEWAY));
}

const commands = {
  audit: {
    sizes: [2],
    async invoke([root, destination]) {
      return publishReport(destination, await inspectBundle(root));
    },
  },
  summary: {
    sizes: [1],
    async invoke([root]) {
      const full = await inspectBundle(root);
      return {
        station: full.station,
        period: full.period,
        controller: full.coverage,
        gateway: full.gateway,
        connectorSummary: full.connectorSummary,
        instances: full.instances.map((instance) => ({
          id: instance.id,
          audience: instance.audience,
          gateway: instance.gateway,
          connectorSummary: instance.connectorSummary,
        })),
      };
    },
  },
  explain: {
    sizes: [3, 4],
    async invoke([report, port, tick, instance]) {
      const saved = await readReport(report);
      return explain(saved.report, port, ordinal(tick), instance);
    },
  },
  trace: {
    sizes: [4, 5],
    async invoke([report, root, port, tick, instance]) {
      const saved = await readReport(report);
      return tracePoint(saved.report, root, port, ordinal(tick), instance);
    },
  },
  quality: {
    sizes: [4],
    async invoke([report, connector, start, end]) {
      const saved = await readReport(report);
      return qualityWindow(saved.report, connector, ordinal(start), ordinal(end));
    },
  },
  visits: {
    sizes: [2],
    async invoke([report, visits]) {
      const saved = await readReport(report);
      const input = await loadVisitInput(visits);
      return reviewVisits(saved.report, input);
    },
  },
  dispute: {
    sizes: [2, 3],
    async invoke([report, feedback, feedbackId]) {
      const saved = await readReport(report);
      const input = await loadVisitInput(feedback);
      const review = reviewVisits(saved.report, input);
      const targetId = feedbackId
        ?? (input.visits.length === 1 ? input.visits[0].id : null);
      if (!targetId) {
        throw new Error('反馈文件包含多条记录时必须提供反馈标识');
      }
      return disputeView(review, targetId);
    },
  },
  audience: {
    sizes: [1, 2],
    async invoke([report, visits]) {
      const saved = await readReport(report);
      if (!visits) {
        return {
          station: saved.report.station,
          period: saved.report.period,
          note: '仅按实例汇总公开展示时长，不能替代从导航承诺到到场的单次行程核对',
          instances: saved.report.instances.map((instance) => ({
            id: instance.id,
            audience: instance.audience,
            gateway: instance.gateway,
            connectorSummary: instance.connectorSummary,
          })),
        };
      }
      const input = await loadVisitInput(visits);
      const review = reviewVisits(saved.report, input);
      return {
        station: review.station,
        period: review.period,
        counts: review.counts,
        findings: review.findings,
        dedup: review.dedup,
        audienceImpact: review.audienceImpact,
        guns: review.guns,
      };
    },
  },
  verify: {
    sizes: [2, 3],
    invoke: ([report, root, expected]) => verifyReport(report, root, expected),
  },
};

// 客服/运营视角的短别名，与正式命令同一实现。
commands.feedback = commands.dispute;
commands.impact = commands.audience;

export async function main(argv, out = process.stdout, err = process.stderr) {
  const [name, ...args] = argv;
  if (name === '--help' && !args.length) {
    out.write(HELP + '\n');
    return 0;
  }
  const command = Object.hasOwn(commands, name) && commands[name];
  if (!command || !command.sizes.includes(args.length)) {
    err.write(HELP + '\n');
    return 2;
  }
  try {
    out.write(JSON.stringify(await command.invoke(args), null, 2) + '\n');
    return 0;
  } catch (error) {
    err.write(`复盘失败：${error.message}\n`);
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await main(process.argv.slice(2));
}
