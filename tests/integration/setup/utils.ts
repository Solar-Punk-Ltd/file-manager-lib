import { BatchId, Bee, BeeRequestOptions, EthAddress, FeedIndex, PrivateKey, Topic } from '@ethersphere/bee-js';

import {
  BEE_URL,
  DEFAULT_BATCH_AMOUNT,
  DEFAULT_BATCH_DEPTH,
  DEFAULT_MOCK_SIGNER,
  retryOnPropagationDelay,
} from '../../utils';

import { getFeedData } from '@/utils/bee';
import { ADMIN_STAMP_LABEL } from '@/utils/constants';
import { generateRandomBytes } from '@/utils/crypto';

interface BeeWithStampAndSigner {
  bee: Bee;
  ownerStamp: BatchId;
  signer: PrivateKey;
}

let globalAdminStamp: BatchId | null = null;

export async function ensureUniqueSignerWithStamp(isNewSigner: boolean = true): Promise<BeeWithStampAndSigner> {
  const signerBytes = generateRandomBytes(PrivateKey.LENGTH);
  const signer = isNewSigner ? new PrivateKey(signerBytes) : DEFAULT_MOCK_SIGNER;

  const bee = new Bee(BEE_URL, { signer });

  if (!globalAdminStamp) {
    try {
      globalAdminStamp = await buyStampSerialized(bee, DEFAULT_BATCH_AMOUNT, DEFAULT_BATCH_DEPTH, ADMIN_STAMP_LABEL);
    } catch (error: any) {
      console.error('Failed to create/find owner stamp:', error);
      throw error;
    }
  }

  return { bee, ownerStamp: globalAdminStamp, signer };
}

export function resetGlobalStampState(): void {
  globalAdminStamp = null;
}

// Stamp creation is an on-chain op; a Bee node rejects simultaneous ones. A batch that never turns usable is bought again.
const RETRYABLE = /simultaneous on-chain operations|too many requests|\b429\b|postage stamp to become usable/i;

export async function buyStampSerialized(
  bee: Bee,
  amount: string | bigint,
  depth: number,
  label?: string,
  requestOptions?: BeeRequestOptions,
  attempts = 20,
): Promise<BatchId> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await buyStamp(bee, amount, depth, label, requestOptions);
    } catch (err: unknown) {
      lastError = err;
      const haystack = `${(err as any)?.message ?? ''} ${(err as any)?.status ?? ''} ${(err as any)?.code ?? ''}`;
      if (i === attempts - 1 || !RETRYABLE.test(haystack)) {
        throw err;
      }
      const base = 500 * (i + 1);
      await new Promise((resolve) => setTimeout(resolve, base + Math.floor(Math.random() * base)));
    }
  }
  throw lastError;
}

export async function buyStamp(
  bee: Bee,
  amount: string | bigint,
  depth: number,
  label?: string,
  requestOptions?: BeeRequestOptions,
): Promise<BatchId> {
  const stamp = (await bee.stamp.getAll(requestOptions)).find((b) => b.label === label);
  if (stamp && stamp.usable) {
    return stamp.batchID;
  }

  return await bee.stamp.create(amount, depth, {
    waitForUsable: true,
    label,
  });
}

// A feed lookup right after a write can still report the previous head, and the next version is derived from it.
export async function waitForFeedHead(
  bee: Bee,
  topic: string | Topic,
  owner: string | EthAddress,
  index: bigint,
): Promise<void> {
  await retryOnPropagationDelay(
    async () => {
      const { feedIndex } = await getFeedData(bee, new Topic(topic), owner);
      if (feedIndex.equals(FeedIndex.MINUS_ONE) || feedIndex.toBigInt() < index) {
        throw new Error(`Feed head ${feedIndex.toString()} has not reached index ${index}`);
      }
    },
    10,
    500,
  );
}
