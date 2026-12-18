// Offline runner for the Plan B extended-trend causal replay over downloaded
// broker-native M1 data. Research tooling only: no database, no broker, no
// order path. Usage:
//   pnpm --filter @irexpro/api exec ts-node -T \
//     scripts/run-planb-extended-trend-causal-replay.ts \
//     --data-dir <dir> --out <report.json>
//
// The data directory must contain <INSTRUMENT>-m1.jsonl candle files and
// optional <INSTRUMENT>-spread.json spread maps (see scripts/download
// tooling). Every produced number is a study observation with execution
// authority NONE.

import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  runExtendedTrendCausalReplay,
  type ExtendedTrendReplayCandle,
  type ExtendedTrendReplayInstrumentData,
} from '../src/modules/ai/planb-extended-trend-causal-replay';

interface Args {
  dataDir: string;
  out: string;
  decisionStart: string;
  decisionEnd: string;
  holdoutStart: string;
  stride: number;
}

function parseArgs(argv: string[]): Args {
  const args: Record<string, string> = {};
  for (let index = 2; index < argv.length; index += 2) {
    args[argv[index]!] = argv[index + 1] ?? '';
  }
  if (
    !args['--data-dir'] ||
    !args['--out'] ||
    !args['--decision-start'] ||
    !args['--decision-end']
  ) {
    throw new Error(
      'usage: run-planb-extended-trend-causal-replay.ts --data-dir <dir> --out <file> ' +
        '--decision-start <iso> --decision-end <iso> [--holdout-start <iso>] [--stride 1]',
    );
  }
  return {
    dataDir: args['--data-dir']!,
    out: args['--out']!,
    decisionStart: args['--decision-start']!,
    decisionEnd: args['--decision-end']!,
    holdoutStart: args['--holdout-start'] ?? '',
    stride: Number(args['--stride'] ?? '1'),
  };
}

function main(): void {
  const args = parseArgs(process.argv);
  const files = fs.readdirSync(args.dataDir).filter((name) => name.endsWith('-m1.jsonl'));
  if (files.length === 0) throw new Error(`no *-m1.jsonl files under ${args.dataDir}`);
  const data: ExtendedTrendReplayInstrumentData[] = [];
  for (const file of files) {
    const instrument = path.basename(file, '-m1.jsonl');
    const candles: ExtendedTrendReplayCandle[] = [];
    for (const line of fs
      .readFileSync(path.join(args.dataDir, file), 'utf8')
      .split('\n')
      .filter(Boolean)) {
      candles.push(JSON.parse(line) as ExtendedTrendReplayCandle);
    }
    let spreadByMinute: Record<string, number> | undefined;
    const spreadPath = path.join(args.dataDir, `${instrument}-spread.json`);
    if (fs.existsSync(spreadPath)) {
      spreadByMinute = JSON.parse(fs.readFileSync(spreadPath, 'utf8')) as Record<string, number>;
    }
    data.push({ instrument, m1: candles, spreadByMinute });
    process.stderr.write(`loaded ${instrument}: ${candles.length} M1 candles\n`);
  }

  const report = runExtendedTrendCausalReplay(data, {
    decisionStartTime: args.decisionStart,
    decisionEndTime: args.decisionEnd,
    holdoutStartTime: args.holdoutStart || null,
    fallbackSpreadPrice: 0.00012,
    // Production PAPER_MARKET_SPECS conservative per-pair spread assumptions.
    fallbackSpreadByInstrument: {
      EURUSD: 0.0001,
      GBPUSD: 0.00012,
      USDJPY: 0.01,
      AUDUSD: 0.0001,
      USDCAD: 0.00012,
      USDCHF: 0.00012,
    },
    decisionStrideMinutes: args.stride,
  });

  fs.writeFileSync(args.out, JSON.stringify(report, null, 1));
  const arms = report.arms;
  process.stderr.write(
    [
      `evaluatedSlots=${report.evaluatedDecisionSlots}`,
      `timingEligible=${report.m1TimingEligibleSlots}`,
      `coreFailed=${report.excludedCounts.coreAdmissionFailed}`,
      `falseRejections=${report.armAFalseRejections.length}`,
      `armA=${arms.ARM_A_PRODUCTION_THRESHOLD.admitted}`,
      `armB=${arms.ARM_B_STRUCTURE_AWARE.admitted}`,
      `armC=${arms.ARM_C_EXHAUSTION_EVIDENCE.admitted}`,
      `deployed=${arms.DEPLOYED_STRUCTURE_AWARE_POLICY.admitted}`,
      `holdoutArmB=${report.armsHoldout.ARM_B_STRUCTURE_AWARE.admitted}`,
    ].join(' ') + '\n',
  );
}

main();
