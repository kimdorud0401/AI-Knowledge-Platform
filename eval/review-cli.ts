import fs from 'node:fs';
import path from 'node:path';
import { assessSemanticReview, createSemanticReview } from './review.js';

try {
  const args = process.argv.slice(2), names = ['--report', '--template', '--review', '--output'];
  if (args.some(arg => !names.some(name => arg.startsWith(`${name}=`)))
    || names.some(name => args.filter(arg => arg.startsWith(`${name}=`)).length > 1)) throw new Error('EVAL_REVIEW_ARGUMENT_INVALID');
  const value = (name: string) => args.find(arg => arg.startsWith(`${name}=`))?.slice(name.length + 1);
  if (!value('--report') || Boolean(value('--template')) === Boolean(value('--review')) || value('--template') && value('--output')) {
    throw new Error('EVAL_REVIEW_ARGUMENT_INVALID');
  }
  const report = JSON.parse(fs.readFileSync(path.resolve(value('--report')!), 'utf8'));
  const destination = value('--template') || value('--output');
  const result = value('--template') ? createSemanticReview(report)
    : assessSemanticReview(report, JSON.parse(fs.readFileSync(path.resolve(value('--review')!), 'utf8')));
  const serialized = JSON.stringify(result, null, 2) + '\n';
  if (destination) {
    const absolute = path.resolve(destination);
    const canonical = (filename: string) => {
      const resolved = fs.existsSync(filename) ? fs.realpathSync(filename) : path.resolve(filename);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    if ([value('--report'), value('--review')].some(input => input && canonical(input) === canonical(absolute))) throw new Error('EVAL_REVIEW_OUTPUT_OVERLAP');
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    // A generated blank template must never overwrite completed review work.
    fs.writeFileSync(absolute, serialized, { flag: value('--template') ? 'wx' : 'w' });
  }
  process.stdout.write(serialized);
  if ('reviewed_evaluation_passed' in result && !result.reviewed_evaluation_passed) process.exitCode = 1;
} catch (error) {
  process.stderr.write(`${error instanceof Error && /^EVAL_REVIEW_[A-Z_]+$/u.test(error.message) ? error.message : 'EVAL_REVIEW_FAILED'}\n`);
  process.exitCode = 1;
}
