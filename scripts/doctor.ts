import { installStreamGuards, outLine } from '../src/meta/cli.ts';
import { runDoctor } from '../src/meta/doctor.ts';

installStreamGuards();

const report = await runDoctor();
outLine(JSON.stringify(report, null, 2));
