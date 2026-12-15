import { Bee } from '@ethersphere/bee-js';
import { execFileSync } from 'child_process';

import { ADMIN_STAMP_LABEL } from '../../../src/utils/constants';
import { BEE_URL, DEFAULT_BATCH_AMOUNT, DEFAULT_BATCH_DEPTH } from '../../utils';

const BEE_FACTORY_TAG = process.env.BEE_FACTORY_TAG ?? 'v2.8.4';

export default async function globalSetup(): Promise<void> {
  console.debug(`Starting bee-factory stack (tag: ${BEE_FACTORY_TAG})...`);

  try {
    execFileSync('npx', ['bee-factory', 'start', '--tag', BEE_FACTORY_TAG], { stdio: 'inherit' });
    console.debug('bee-factory stack started successfully');
  } catch (error) {
    console.error('Error starting bee-factory stack:', error);
    process.exit(1);
  }

  // Every worker needs the shared admin stamp; buying it once here keeps them from racing for it.
  const bee = new Bee(BEE_URL);
  await bee.stamp.create(DEFAULT_BATCH_AMOUNT, DEFAULT_BATCH_DEPTH, { label: ADMIN_STAMP_LABEL, waitForUsable: true });
}
