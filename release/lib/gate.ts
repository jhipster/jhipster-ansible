import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';

import { has, isDryRun, open } from './sh.ts';

export class Stopped extends Error {}

const prompt = async (question: string): Promise<string> => {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
};

/** Opens files for review, in IntelliJ when its `idea` launcher is installed. */
export const openForReview = (files: string[]): void => {
  if (isDryRun()) {
    console.log(`  [dry-run] open for review: ${files.join(', ')}`);
    return;
  }
  if (has('idea')) {
    spawnSync('idea', files, { stdio: 'ignore' });
    return;
  }
  for (const file of files) open(file);
};

/** Asks a yes/no question that doesn't stop the run either way. */
export const confirm = async (question: string): Promise<boolean> => {
  console.log(`\n${question}`);
  if (isDryRun()) {
    console.log('  [dry-run] yes');
    return true;
  }
  for (;;) {
    const answer = (await prompt('[y]es / [n]o: ')).toLowerCase();
    if (answer === 'y' || answer === 'yes') return true;
    if (answer === 'n' || answer === 'no') return false;
  }
};

/**
 * Shows what's about to happen and waits for approval. "n" stops the run; rerunning resumes here.
 * With skip, for steps the rest of the release can do without, it can also return false to skip this one.
 */
export const gate = async (summary: string, files: string[] = [], { skip = false }: { skip?: boolean } = {}): Promise<boolean> => {
  console.log(`\n${summary}`);
  if (isDryRun()) {
    console.log('  [dry-run] approved');
    return true;
  }
  for (;;) {
    const choices = ['[y]es', '[n]o', ...(files.length > 0 ? ['[e]dit'] : []), ...(skip ? ['[s]kip'] : [])].join(' / ');
    const answer = (await prompt(`Go ahead? ${choices}: `)).toLowerCase();
    if (answer === 'y' || answer === 'yes') return true;
    if (skip && (answer === 's' || answer === 'skip')) return false;
    if (answer === 'n' || answer === 'no') throw new Stopped('Stopped at your request. Run the same command to continue from here.');
    if ((answer === 'e' || answer === 'edit') && files.length > 0) {
      openForReview(files);
      await prompt('Press Enter when you have saved your changes. ');
    }
  }
};

/** Asks for a value. In dry-run mode it returns the example instead. */
export const ask = async (question: string, example: string, validate?: (answer: string) => string | undefined): Promise<string> => {
  if (isDryRun()) {
    console.log(`  [dry-run] ${question} -> ${example}`);
    return example;
  }
  for (;;) {
    const answer = await prompt(`${question} `);
    const problem = validate?.(answer);
    if (!problem) return answer;
    console.log(`  ${problem}`);
  }
};

export const waitFor = async (message: string): Promise<void> => {
  if (isDryRun()) {
    console.log(`  [dry-run] ${message}`);
    return;
  }
  await prompt(`${message} Press Enter when done. `);
};
