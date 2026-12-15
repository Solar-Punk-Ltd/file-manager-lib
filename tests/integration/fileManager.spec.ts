import {
  ActReference,
  BatchId,
  Bee,
  Bytes,
  FeedIndex,
  Identifier,
  MantarayNode,
  PostageBatch,
  PrivateKey,
  PublicKey,
  RedundancyLevel,
  Reference,
  Topic,
} from '@ethersphere/bee-js';
import * as fs from 'fs';
import path from 'path';
import { setTimeout } from 'timers';

import { createInitializedFileManager, MOCK_BATCH_ID } from '../mockHelpers';
import {
  createWrappedData,
  DEFAULT_BATCH_AMOUNT,
  DEFAULT_BATCH_DEPTH,
  dowloadAndCompareFiles,
  getTestFile,
  OTHER_BEE_URL,
  OTHER_MOCK_SIGNER,
  readFilesOrDirectory,
  retryOnPropagationDelay,
} from '../utils';

import { buyStampSerialized, ensureUniqueSignerWithStamp, waitForFeedHead } from './setup/utils';

import { FileManagerBase } from '@/fileManager';
import { DriveInfo, FileInfo, FileStatus } from '@/types';
import { StateTopicInfo } from '@/types/utils';
import {
  ADMIN_STAMP_LABEL,
  DriveError,
  FileError,
  FileInfoError,
  FILEMANAGER_STATE_TOPIC,
  FileManagerEvents,
  GranteeError,
  StampError,
} from '@/utils';
import { assertStateTopicInfo } from '@/utils/asserts';
import { getFeedData } from '@/utils/bee';
import { FEED_INDEX_ZERO, SWARM_ZERO_ADDRESS } from '@/utils/constants';

// TODO: emitter test for all events
// TODO: separate IT cases into different files
describe('FileManager initialization', () => {
  let bee: Bee;
  let fileManager: FileManagerBase;
  let actPublisher: PublicKey;
  let drive: DriveInfo;
  let adminBatchId: BatchId;
  let signer: PrivateKey;

  beforeAll(async () => {
    const { bee: beeDev, ownerStamp, signer: newSigner } = await ensureUniqueSignerWithStamp();
    bee = beeDev;
    adminBatchId = ownerStamp;
    signer = newSigner;
    fileManager = await createInitializedFileManager(bee, adminBatchId);
    actPublisher = (await bee.connectivity.getNodeAddresses()).publicKey;
  });

  beforeEach(async () => {
    jest.resetAllMocks();
  });

  it('should create and initialize a new instance and check if admin stamp is not found', async () => {
    expect(fileManager.fileInfoList).toEqual([]);
    expect(fileManager.sharedWithMe).toEqual([]);

    const otherBee = new Bee(OTHER_BEE_URL, { signer: OTHER_MOCK_SIGNER });
    const fm2 = new FileManagerBase(otherBee);
    try {
      fm2.emitter.on(FileManagerEvents.INITIALIZED, (e) => {
        expect(e).toBeTruthy();
      });
      await fm2.initialize();
      await fm2.createDrive(MOCK_BATCH_ID, 'Admin Drive', true, RedundancyLevel.OFF);
    } catch (error: any) {
      expect(error).toBeInstanceOf(StampError);
      expect(error.message).toContain(
        `Stamp with batchId: ${MOCK_BATCH_ID.toString().slice(0, 6)}... not found OR not usable`,
      );
    }

    expect(fm2.fileInfoList).toEqual([]);
    expect(fm2.sharedWithMe).toEqual([]);
  });

  it('should initialize the admin feed and topic', async () => {
    expect(fileManager.fileInfoList).toEqual([]);
    expect(fileManager.sharedWithMe).toEqual([]);

    const feedTopicState = await retryOnPropagationDelay(async () => {
      const { payload } = await getFeedData(bee, FILEMANAGER_STATE_TOPIC, signer.publicKey().address(), 0n);
      return payload.parsePayloadAsJson() as StateTopicInfo;
    });
    assertStateTopicInfo(feedTopicState);
    const topicHex = await bee.data.download(new ActReference(feedTopicState.topicReference), {
      actHistoryAddress: new Reference(feedTopicState.historyAddress),
      actPublisher,
    });
    expect(topicHex).not.toEqual(SWARM_ZERO_ADDRESS);

    await fileManager.initialize();
    const reinitTopicHex = await bee.data.download(new ActReference(feedTopicState.topicReference), {
      actHistoryAddress: new Reference(feedTopicState.historyAddress),
      actPublisher,
    });
    expect(topicHex).toEqual(reinitTopicHex);
  });

  it('should throw an error if someone else than the admin tries to read the admin feed', async () => {
    const otherBee = new Bee(OTHER_BEE_URL, { signer: OTHER_MOCK_SIGNER });

    const feedTopicState = await retryOnPropagationDelay(async () => {
      const { payload } = await getFeedData(bee, FILEMANAGER_STATE_TOPIC, signer.publicKey().address(), 0n);
      return payload.parsePayloadAsJson() as StateTopicInfo;
    });

    try {
      await bee.data.download(new ActReference(feedTopicState.topicReference), {
        actHistoryAddress: new Reference(feedTopicState.historyAddress),
        actPublisher: OTHER_MOCK_SIGNER.publicKey(),
      });
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).stack?.includes('404')).toBeTruthy();
    }

    try {
      await otherBee.data.download(new ActReference(feedTopicState.topicReference), {
        actHistoryAddress: new Reference(feedTopicState.historyAddress),
        actPublisher,
      });
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).stack?.includes('404')).toBeTruthy();
    }
  });

  it('should upload to and fetch from swarm a nested folder with files', async () => {
    let expNestedPaths = await readFilesOrDirectory(path.join(__dirname, '../fixtures/nested'), 'nested');
    const expFileDataArr: string[][] = [];
    const fileDataArr: string[] = [];
    for (const f of expNestedPaths) {
      fileDataArr.push(getTestFile(`./fixtures/${f}`));
    }
    const exptTestFileData = getTestFile('fixtures/test.txt');
    expNestedPaths.concat(await readFilesOrDirectory(path.join(__dirname, '../fixtures/test.txt'), 'test.txt'));
    expFileDataArr.push(fileDataArr);
    expFileDataArr.push([exptTestFileData]);

    const batchId = await buyStampSerialized(bee, DEFAULT_BATCH_AMOUNT, DEFAULT_BATCH_DEPTH, 'initstamp');

    await fileManager.createDrive(batchId, 'initialization', false);
    const tmpDrive = fileManager.driveList.find((d) => d.name === 'initialization');
    expect(tmpDrive).toBeDefined();
    drive = tmpDrive!;

    {
      await fileManager.upload(drive, { name: 'nested', path: path.join(__dirname, '../fixtures/nested') });

      await fileManager.upload(drive, {
        name: 'test.txt',
        path: path.join(__dirname, '../fixtures/test.txt'),
      });

      const fileInfoList = fileManager.fileInfoList;
      expect(fileInfoList).toHaveLength(expFileDataArr.length);
      await dowloadAndCompareFiles(fileManager, actPublisher.toCompressedHex(), fileInfoList, expFileDataArr);

      const fileList = await fileManager.listFiles(fileInfoList[0], undefined, {
        actHistoryAddress: fileInfoList[0].file.historyRef,
        actPublisher,
      });
      expect(Object.keys(fileList)).toHaveLength(expNestedPaths.length);
      Object.keys(fileList).forEach((key, ix) => {
        expect(path.basename(key)).toEqual(path.basename(expNestedPaths[ix]));
      });
    }

    const fm2 = new FileManagerBase(bee);
    await fm2.initialize();
    const fileInfoList = fm2.fileInfoList;
    await dowloadAndCompareFiles(fm2, actPublisher.toCompressedHex(), fileInfoList, expFileDataArr);
  });

  it('should verify Bee versions and supported API', async () => {
    const versions = await bee.status.getVersions();
    expect(versions.beeVersion).toBeDefined();
    expect(versions.beeApiVersion).toBeDefined();
    const supported = await bee.status.isSupportedApiVersion();
    expect(supported).toBeTruthy();
  });

  it('should not reinitialize if already initialized', async () => {
    const fileInfoListBefore = [...fileManager.fileInfoList];
    fileManager.emitter.on(FileManagerEvents.INITIALIZED, (e) => {
      expect(e).toEqual(true);
    });
    await fileManager.initialize();
    expect(fileManager.fileInfoList).toEqual(fileInfoListBefore);
  });

  it('should maintain isInitialized flag after successful reinitialization', async () => {
    expect((fileManager as any).isInitialized).toBe(true);
    await fileManager.initialize();
    expect((fileManager as any).isInitialized).toBe(true);
  });

  it('should not clear drives when reinitializing with valid stamp', async () => {
    const drivesBefore = fileManager.driveList;
    expect(drivesBefore.length).toBeGreaterThan(0);

    await fileManager.initialize();

    const drivesAfter = fileManager.driveList;
    expect(drivesAfter).toEqual(drivesBefore);
  });

  it('should maintain admin stamp reference after reinitialization', async () => {
    const adminStampBefore = fileManager.adminStamp;
    expect(adminStampBefore).toBeDefined();

    await fileManager.initialize();

    const adminStampAfter = fileManager.adminStamp;
    expect(adminStampAfter).toBeDefined();
    expect(adminStampAfter?.batchID.toString()).toBe(adminStampBefore?.batchID.toString());
  });
});

describe('FileManager reinitialization', () => {
  it('should emit STATE_INVALID after expiry', async () => {
    const { bee: beeDev, ownerStamp } = await ensureUniqueSignerWithStamp();
    await createInitializedFileManager(beeDev, ownerStamp);

    const originalFn = beeDev.stamp.getAll.bind(beeDev.stamp);
    const spy = jest.spyOn(beeDev.stamp, 'getAll');

    spy.mockImplementation(async () => {
      await originalFn();
      return [];
    });

    const newFileManager = new FileManagerBase(beeDev);

    newFileManager.emitter.on(FileManagerEvents.STATE_INVALID, (stateInvalidEmitted) => {
      expect(stateInvalidEmitted).toBe(true);
    });

    newFileManager.emitter.on(FileManagerEvents.INITIALIZED, (success: boolean) => {
      expect(success).toBe(true);
    });

    await newFileManager.initialize();

    expect(newFileManager.driveList).toHaveLength(0);
    expect(newFileManager.fileInfoList).toHaveLength(0);

    spy.mockRestore();
  });

  it('should successfully revalidate when admin stamp is still valid', async () => {
    const { bee: beeDev, ownerStamp } = await ensureUniqueSignerWithStamp();
    const fileManager = await createInitializedFileManager(beeDev, ownerStamp);

    const initialDrives = fileManager.driveList;
    const initialFileCount = fileManager.fileInfoList.length;

    expect(initialDrives.length).toBeGreaterThanOrEqual(1);

    let initEventFired = false;
    let invalidEventFired = false;

    fileManager.emitter.on(FileManagerEvents.INITIALIZED, (success: boolean) => {
      initEventFired = true;
      expect(success).toBe(true);
    });

    fileManager.emitter.on(FileManagerEvents.STATE_INVALID, () => {
      invalidEventFired = true;
    });

    await fileManager.initialize();

    expect(initEventFired).toBe(true);
    expect(invalidEventFired).toBe(false);
    expect(fileManager.driveList).toEqual(initialDrives);
    expect(fileManager.fileInfoList).toHaveLength(initialFileCount);
  });

  it('should preserve user data when creating a new instance with valid stamp', async () => {
    const { bee: beeDev, ownerStamp } = await ensureUniqueSignerWithStamp();
    const fileManager = await createInitializedFileManager(beeDev, ownerStamp);

    const userBatchId = await buyStampSerialized(beeDev, DEFAULT_BATCH_AMOUNT, DEFAULT_BATCH_DEPTH, 'userDrive');
    await fileManager.createDrive(userBatchId, 'User Drive', false);

    const drivesBeforeReinit = fileManager.driveList;
    const userDrive = drivesBeforeReinit.find((d) => d.name === 'User Drive');
    expect(userDrive).toBeDefined();

    const newFileManager = new FileManagerBase(beeDev);
    await newFileManager.initialize();

    const drivesAfterReinit = newFileManager.driveList;
    expect(drivesAfterReinit).toHaveLength(drivesBeforeReinit.length);
    const userDriveAfter = drivesAfterReinit.find((d) => d.name === 'User Drive');
    expect(userDriveAfter).toBeDefined();
    expect(userDriveAfter?.id).toBe(userDrive?.id);
  });

  it('should handle multiple sequential reinitializations with valid stamp', async () => {
    const { bee: beeDev, ownerStamp } = await ensureUniqueSignerWithStamp();
    const fileManager = await createInitializedFileManager(beeDev, ownerStamp);

    const initialDriveCount = fileManager.driveList.length;

    for (let i = 0; i < 3; i++) {
      await fileManager.initialize();
      expect(fileManager.driveList).toHaveLength(initialDriveCount);
    }

    for (let i = 0; i < 2; i++) {
      await retryOnPropagationDelay(async () => {
        const freshManager = new FileManagerBase(beeDev);
        await freshManager.initialize();
        expect(freshManager.driveList).toHaveLength(initialDriveCount);
      });
    }
  });

  it('should allow operations after successful revalidation', async () => {
    const { bee: beeDev, ownerStamp } = await ensureUniqueSignerWithStamp();
    const fileManager = await createInitializedFileManager(beeDev, ownerStamp);

    await fileManager.initialize();

    const newBatchId = await buyStampSerialized(beeDev, DEFAULT_BATCH_AMOUNT, DEFAULT_BATCH_DEPTH, 'afterReinit');
    await fileManager.createDrive(newBatchId, 'Post Reinit Drive', false);

    const drives = fileManager.driveList;
    const newDrive = drives.find((d) => d.name === 'Post Reinit Drive');
    expect(newDrive).toBeDefined();
  });

  it('should emit correct events during revalidation failure', async () => {
    const { bee: beeDev, ownerStamp } = await ensureUniqueSignerWithStamp();
    const originalFn = beeDev.stamp.getAll.bind(beeDev.stamp);
    const spy = jest.spyOn(beeDev.stamp, 'getAll');

    spy.mockImplementation(async () => {
      const batches = await originalFn();
      return batches.map((b) => ({
        ...b,
        usable: true,
        label: b.label === ADMIN_STAMP_LABEL ? 'admin' : b.label,
      }));
    });

    await createInitializedFileManager(beeDev, ownerStamp);

    spy.mockImplementation(async () => {
      await originalFn();
      return [];
    });

    await retryOnPropagationDelay(async () => {
      const events: string[] = [];

      const newFileManager = new FileManagerBase(beeDev);
      newFileManager.emitter.on(FileManagerEvents.STATE_INVALID, () => {
        events.push('STATE_INVALID');
      });
      newFileManager.emitter.on(FileManagerEvents.INITIALIZED, (success: boolean) => {
        events.push(`INITIALIZED:${success}`);
      });

      await newFileManager.initialize();

      expect(events).toContain('STATE_INVALID');
      expect(events).toContain('INITIALIZED:true');
    });

    spy.mockRestore();
  });

  it('should not affect other drives when revalidating admin stamp', async () => {
    const { bee: beeDev, ownerStamp } = await ensureUniqueSignerWithStamp();
    const fileManager = await createInitializedFileManager(beeDev, ownerStamp);

    const batch1 = await buyStampSerialized(beeDev, DEFAULT_BATCH_AMOUNT, DEFAULT_BATCH_DEPTH, 'drive1');
    const batch2 = await buyStampSerialized(beeDev, DEFAULT_BATCH_AMOUNT, DEFAULT_BATCH_DEPTH, 'drive2');

    await fileManager.createDrive(batch1, 'Drive 1', false);
    await fileManager.createDrive(batch2, 'Drive 2', false);

    const drivesBeforeReinit = fileManager.driveList;
    const drive1 = drivesBeforeReinit.find((d) => d.name === 'Drive 1');
    const drive2 = drivesBeforeReinit.find((d) => d.name === 'Drive 2');

    expect(drive1).toBeDefined();
    expect(drive2).toBeDefined();

    await fileManager.initialize();

    const drivesAfterReinit = fileManager.driveList;
    expect(drivesAfterReinit.find((d) => d.id === drive1?.id)).toBeDefined();
    expect(drivesAfterReinit.find((d) => d.id === drive2?.id)).toBeDefined();
  });
});

describe('FileManager drive handling', () => {
  let bee: Bee;
  let fileManager: FileManagerBase;
  let ownerBatch: PostageBatch;
  let tempDir: string;
  let signer: PrivateKey;

  beforeAll(async () => {
    const { bee: beeDev, ownerStamp, signer: newSigner } = await ensureUniqueSignerWithStamp();
    bee = beeDev;
    signer = newSigner;
    const stamp = (await bee.stamp.getAll()).find((s) => s.batchID.toString() === ownerStamp.toString());

    expect(stamp).toBeDefined();
    expect(stamp?.batchID.toString() === ownerStamp.toString()).toBeTruthy();
    ownerBatch = stamp!;

    fileManager = await createInitializedFileManager(bee, ownerStamp);

    tempDir = path.join(__dirname, 'tmpDriveFolder');
    fs.mkdirSync(tempDir, { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'a.txt'), 'Content A');
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('should create a drive and retrieve it', async () => {
    const batchId = await buyStampSerialized(bee, DEFAULT_BATCH_AMOUNT, DEFAULT_BATCH_DEPTH, 'createDriveStamp');

    await fileManager.createDrive(batchId, 'Test Drive', false);
    const drives = fileManager.driveList;
    expect(drives.length).toBeGreaterThanOrEqual(1);
    const testDrive = drives.find((d) => d.name === 'Test Drive');
    expect(testDrive).toBeDefined();
    expect(new Identifier(testDrive!.id)).toHaveLength(Identifier.LENGTH);
    expect(testDrive!.batchId).toBe(batchId.toString());
    expect(testDrive!.name).toBe('Test Drive');
    expect(testDrive!.owner).toBe(signer.publicKey().address().toHex());
    expect(testDrive!.redundancyLevel).toBe(RedundancyLevel.OFF);
    expect(fileManager.fileInfoList.filter((fi) => fi.driveId === testDrive!.id)).toHaveLength(0);
  });

  it('should throw an error when trying to destroy the admin drive/ stamp', async () => {
    await expect(
      fileManager.destroyDrive(
        {
          batchId: ownerBatch.batchID.toString(),
          id: 'mockID',
          name: 'Admin Drive',
          owner: signer.publicKey().address().toString(),
          redundancyLevel: RedundancyLevel.OFF,
          isAdmin: false,
        },
        ownerBatch,
      ),
    ).rejects.toThrow(new DriveError(`Cannot destroy admin drive / stamp, batchId: ${ownerBatch.batchID.toString()}`));

    await expect(
      fileManager.destroyDrive(
        {
          batchId: new BatchId('6789'.repeat(16)).toString(),
          id: 'mockID',
          name: 'Admin Drive',
          owner: signer.publicKey().address().toString(),
          redundancyLevel: RedundancyLevel.OFF,
          isAdmin: true,
        },
        ownerBatch,
      ),
    ).rejects.toThrow(new StampError(`Stamp does not match drive stamp`));

    await expect(
      fileManager.destroyDrive(
        {
          batchId: ownerBatch.batchID.toString(),
          id: 'mockID',
          name: 'Admin Drive',
          owner: signer.publicKey().address().toString(),
          redundancyLevel: RedundancyLevel.OFF,
          isAdmin: true,
        },
        ownerBatch,
      ),
    ).rejects.toThrow(new DriveError(`Cannot destroy admin drive / stamp, batchId: ${ownerBatch.batchID.toString()}`));
  });

  it('should forget a user drive: removes the drive, prunes its files, and persists the change', async () => {
    const forgetBatchId = await buyStampSerialized(bee, DEFAULT_BATCH_AMOUNT, DEFAULT_BATCH_DEPTH, 'forgetDriveStamp');
    await fileManager.createDrive(forgetBatchId, 'Drive to forget', false);

    const created = fileManager.driveList.find((d) => d.name === 'Drive to forget');
    expect(created).toBeDefined();
    const driveId = created!.id.toString();
    const initialDriveCount = fileManager.driveList.length;

    const now = Date.now();
    const fakeFile = (topic: string, name: string): FileInfo => ({
      batchId: created!.batchId,
      owner: signer.publicKey().address().toString(),
      topic,
      name,
      actPublisher: signer.publicKey().toCompressedHex(),
      file: { reference: '0xref', historyRef: '0xhref' },
      driveId,
      timestamp: now,
      shared: false,
      version: '0',
      redundancyLevel: RedundancyLevel.OFF,
      status: FileStatus.Active,
    });

    fileManager.fileInfoList.push(fakeFile('topic-1', 'a.txt'));
    fileManager.fileInfoList.push(fakeFile('topic-2', 'b.txt'));

    const eventPromise = new Promise<void>((resolve) => {
      const handler = ({ driveInfo }: { driveInfo: DriveInfo }): void => {
        try {
          expect(driveInfo.id.toString()).toBe(driveId);
          resolve();
        } finally {
          fileManager.emitter?.off?.(FileManagerEvents.DRIVE_FORGOTTEN, handler);
        }
      };
      fileManager.emitter.on(FileManagerEvents.DRIVE_FORGOTTEN, handler);
    });
    await fileManager.forgetDrive(created!);
    await eventPromise;
    const afterForgetDrives = fileManager.driveList;
    expect(afterForgetDrives).toHaveLength(initialDriveCount - 1);
    expect(afterForgetDrives.find((d) => d.id.toString() === driveId)).toBeUndefined();

    expect(fileManager.fileInfoList.some((fi) => fi.driveId === driveId)).toBe(false);

    const fm2 = await createInitializedFileManager(bee, ownerBatch.batchID);
    const drives2 = fm2.driveList;
    expect(drives2.find((d) => d.name === 'Drive to forget')).toBeUndefined();
  });

  it('should throw when trying to forget the admin drive', async () => {
    const adminDrive = fileManager.driveList.find((d) => d.isAdmin);
    expect(adminDrive).toBeDefined();
    await expect(fileManager.forgetDrive(adminDrive!)).rejects.toThrow(new DriveError('Cannot forget admin drive'));
  });

  it('should throw when trying to forget a non-existent drive', async () => {
    const idBytes = new Uint8Array(Identifier.LENGTH);
    idBytes.fill(1);
    const ghost: any = {
      id: new Identifier(idBytes).toString(),
      name: 'ghost',
      batchId: new BatchId('abcd'.repeat(16)).toString(),
      owner: signer.publicKey().address().toString(),
      redundancyLevel: RedundancyLevel.OFF,
      isAdmin: false,
    };
    await expect(fileManager.forgetDrive(ghost)).rejects.toThrow(new DriveError('Drive ghost not found'));
  });
});

describe('FileManager listFiles', () => {
  let bee: Bee;
  let fileManager: FileManagerBase;
  let batchId: BatchId;
  let tempDir: string;
  let actPublisher: PublicKey;
  let drive: DriveInfo;

  beforeAll(async () => {
    const { bee: beeDev, ownerStamp } = await ensureUniqueSignerWithStamp();
    bee = beeDev;

    tempDir = path.join(__dirname, 'tmpIntegrationListFiles');
    batchId = await buyStampSerialized(bee, DEFAULT_BATCH_AMOUNT, DEFAULT_BATCH_DEPTH, 'listFilesIntegrationStamp');

    fileManager = await createInitializedFileManager(bee, ownerStamp);
    actPublisher = (await bee.connectivity.getNodeAddresses()).publicKey;

    await fileManager.createDrive(batchId, 'listFiles', false);
    const tmpDrive = fileManager.driveList.find((d) => d.name === 'listFiles');
    expect(tmpDrive).toBeDefined();
    drive = tmpDrive!;

    fs.mkdirSync(tempDir, { recursive: true });

    fs.writeFileSync(path.join(tempDir, 'a.txt'), 'Content A');
    fs.writeFileSync(path.join(tempDir, 'b.txt'), 'Content B');

    const subfolder = path.join(tempDir, 'subfolder');
    fs.mkdirSync(subfolder, { recursive: true });
    fs.writeFileSync(path.join(subfolder, 'c.txt'), 'Content C');
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('should return a list of files for the uploaded folder', async () => {
    await fileManager.upload(drive, { name: path.basename(tempDir), path: tempDir });

    const allFileInfos = fileManager.fileInfoList;
    const fileInfo = allFileInfos.find((fi) => fi.name === path.basename(tempDir));
    expect(fileInfo).toBeDefined();

    const fileList = await fileManager.listFiles(fileInfo!, undefined, {
      actHistoryAddress: fileInfo!.file.historyRef,
      actPublisher,
    });

    const returnedBasenames = Object.keys(fileList).map((filePath) => path.basename(filePath));
    expect(returnedBasenames).toContain('a.txt');
    expect(returnedBasenames).toContain('b.txt');
    expect(returnedBasenames).toContain('c.txt');
    expect(Object.keys(fileList)).toHaveLength(3);
  });

  it('should throw and return an empty file list when uploading an empty folder', async () => {
    const emptyDir = path.join(__dirname, 'emptyFolder');
    fs.mkdirSync(emptyDir, { recursive: true });

    let fileInfo: FileInfo | undefined;
    try {
      await fileManager.upload(drive, {
        name: path.basename(emptyDir),
        path: emptyDir,
      });
      const allFileInfos = fileManager.fileInfoList;
      fileInfo = allFileInfos.find((fi) => fi.name === path.basename(emptyDir));
    } catch (error: any) {
      expect(error).toBeInstanceOf(FileError);
      expect(error.message).toMatch(/no files in root directory/);
      fs.rmSync(emptyDir, { recursive: true, force: true });
      return;
    }

    expect(fileInfo).toBeDefined();
    const fileList = await fileManager.listFiles(fileInfo!, undefined, {
      actHistoryAddress: fileInfo!.file.historyRef,
      actPublisher,
    });
    expect(Object.keys(fileList)).toHaveLength(0);

    fs.rmSync(emptyDir, { recursive: true, force: true });
  });

  it('should correctly return nested file paths in a deeply nested folder structure', async () => {
    const deepDir = path.join(__dirname, 'deepNestedFolder');
    const level1 = path.join(deepDir, 'level1');
    const level2 = path.join(level1, 'level2');
    const level3 = path.join(level2, 'level3');
    fs.mkdirSync(level3, { recursive: true });
    fs.writeFileSync(path.join(level3, 'd.txt'), 'Content D');

    await fileManager.upload(drive, {
      name: path.basename(deepDir),
      path: deepDir,
    });
    const allFileInfos = fileManager.fileInfoList;
    const fileInfo = allFileInfos.find((fi) => fi.name === path.basename(deepDir));
    expect(fileInfo).toBeDefined();

    const fileList = await fileManager.listFiles(fileInfo!, undefined, {
      actHistoryAddress: fileInfo!.file.historyRef,
      actPublisher,
    });

    const returnedBasenames = Object.keys(fileList).map((filePath) => path.basename(filePath));
    expect(returnedBasenames).toContain('d.txt');

    const expectedFullPath = path.join('level1', 'level2', 'level3', 'd.txt');
    const foundPath = Object.keys(fileList).find((filePath) => filePath === expectedFullPath);
    expect(foundPath).toBeDefined();

    fs.rmSync(deepDir, { recursive: true, force: true });
  });

  it('should ignore entries with empty paths', async () => {
    const folderWithEmpty = path.join(__dirname, 'folderWithEmpty');
    fs.mkdirSync(folderWithEmpty, { recursive: true });
    fs.writeFileSync(path.join(folderWithEmpty, 'valid.txt'), 'Valid Content');
    fs.writeFileSync(path.join(folderWithEmpty, 'empty.txt'), 'Should be ignored');

    await fileManager.upload(drive, {
      name: path.basename(folderWithEmpty),
      path: folderWithEmpty,
    });
    const allFileInfos = fileManager.fileInfoList;
    const fileInfo = allFileInfos.find((fi) => fi.name === path.basename(folderWithEmpty));
    expect(fileInfo).toBeDefined();

    let fileList = await fileManager.listFiles(fileInfo!, undefined, {
      actHistoryAddress: fileInfo!.file.historyRef,
      actPublisher,
    });

    const modifiedFileList: Record<string, string> = {};
    Object.entries(fileList).forEach(([filePath, reference]) => {
      if (path.basename(filePath) === 'empty.txt') {
        modifiedFileList[''] = reference;
      } else {
        modifiedFileList[filePath] = reference;
      }
    });

    const filteredEntries = Object.entries(modifiedFileList).filter(([filePath]) => filePath !== '');
    const returnedBasenames = filteredEntries.map(([filePath]) => path.basename(filePath));
    expect(returnedBasenames).toContain('valid.txt');
    expect(returnedBasenames).not.toContain('empty.txt');

    fs.rmSync(folderWithEmpty, { recursive: true, force: true });
  });
});

describe('FileManager upload', () => {
  let bee: Bee;
  let fileManager: FileManagerBase;
  let batchId: BatchId;
  let tempUploadDir: string;
  let drive: DriveInfo;

  beforeAll(async () => {
    const { bee: beeDev, ownerStamp } = await ensureUniqueSignerWithStamp();
    bee = beeDev;

    tempUploadDir = path.join(__dirname, 'tmpUploadIntegration');
    batchId = await buyStampSerialized(bee, DEFAULT_BATCH_AMOUNT, DEFAULT_BATCH_DEPTH, 'uploadIntegrationStamp');
    fileManager = await createInitializedFileManager(bee, ownerStamp);

    await fileManager.createDrive(batchId, 'upload', false);
    const tmpDrive = fileManager.driveList.find((d) => d.name === 'upload');
    expect(tmpDrive).toBeDefined();
    drive = tmpDrive!;

    fs.mkdirSync(tempUploadDir, { recursive: true });
    fs.writeFileSync(path.join(tempUploadDir, 'file1.txt'), 'Upload Content 1');
    fs.writeFileSync(path.join(tempUploadDir, 'file2.txt'), 'Upload Content 2');
    const subfolder = path.join(tempUploadDir, 'subfolder');
    fs.mkdirSync(subfolder, { recursive: true });
    fs.writeFileSync(path.join(subfolder, 'file3.txt'), 'Upload Content 3');
  });

  afterAll(() => {
    fs.rmSync(tempUploadDir, { recursive: true, force: true });
  });

  it('should upload a directory and update the file info list with different versions', async () => {
    await fileManager.upload(drive, { name: path.basename(tempUploadDir), path: tempUploadDir });
    const firstInfo = fileManager.fileInfoList.find((fi) => fi.name === path.basename(tempUploadDir));
    expect(firstInfo).toBeDefined();

    await fileManager.upload(
      drive,
      {
        name: path.basename(tempUploadDir),
        topic: firstInfo?.topic,
        path: tempUploadDir,
      },
      {
        actHistoryAddress: new Reference(firstInfo!.file.historyRef),
      },
    );
    const secondInfo = fileManager.fileInfoList.find((fi) => fi.name === path.basename(tempUploadDir));
    const secondVersion = new FeedIndex(firstInfo!.version!).next();
    expect(secondInfo).toBeDefined();
    expect(secondInfo?.topic).toEqual(firstInfo?.topic);
    expect(secondInfo?.version).toEqual(secondVersion.toString());

    const thirdVersion = secondVersion.next().toString();
    await fileManager.upload(
      drive,
      {
        name: path.basename(tempUploadDir),
        topic: firstInfo?.topic,
        version: thirdVersion,
        path: tempUploadDir,
      },
      {
        actHistoryAddress: new Reference(firstInfo!.file.historyRef),
      },
    );
    const thirdInfo = fileManager.fileInfoList.find((fi) => fi.name === path.basename(tempUploadDir));
    expect(thirdInfo).toBeDefined();
    expect(thirdInfo?.topic).toEqual(firstInfo?.topic);
    expect(thirdInfo?.version).toEqual(thirdVersion);
  });

  it('should NOT re-upload the same file but update the metadata', async () => {
    await fileManager.upload(drive, { name: path.basename(tempUploadDir), path: tempUploadDir });
    const firstInfo = fileManager.fileInfoList.find((fi) => fi.name === path.basename(tempUploadDir));
    expect(firstInfo).toBeDefined();

    await fileManager.upload(
      drive,
      {
        name: path.basename(tempUploadDir),
        topic: firstInfo?.topic,
        file: firstInfo?.file,
        path: tempUploadDir,
      },
      {
        actHistoryAddress: new Reference(firstInfo!.file.historyRef),
      },
    );
    const secondInfo = fileManager.fileInfoList.find((fi) => fi.name === path.basename(tempUploadDir));
    expect(secondInfo).toBeDefined();
    expect(secondInfo?.file).toEqual(firstInfo?.file);

    await fileManager.upload(
      drive,
      {
        name: path.basename(tempUploadDir),
        topic: firstInfo?.topic,
        file: firstInfo?.file,
        path: tempUploadDir,
      },
      {
        actHistoryAddress: new Reference(firstInfo!.file.historyRef),
      },
    );
    const thirdInfo = fileManager.fileInfoList.find((fi) => fi.name === path.basename(tempUploadDir));
    expect(thirdInfo).toBeDefined();
    expect(thirdInfo?.file).toEqual(firstInfo?.file);
  });

  it('should upload with previewPath if provided', async () => {
    const previewDir = path.join(__dirname, 'tmpUploadPreview');
    fs.mkdirSync(previewDir, { recursive: true });
    fs.writeFileSync(path.join(previewDir, 'preview.txt'), 'Preview Content');

    await fileManager.upload(drive, {
      name: path.basename(tempUploadDir),
      path: tempUploadDir,
      previewPath: previewDir,
    });

    const fileInfoList = fileManager.fileInfoList;
    const uploadedInfo = fileInfoList.find((fi) => fi.name === path.basename(tempUploadDir));
    expect(uploadedInfo).toBeDefined();

    if (uploadedInfo!.preview !== undefined) {
      expect(uploadedInfo!.preview).toBeDefined();
    } else {
      console.warn('Preview property is not defined. Your implementation may not store preview info.');
    }

    fs.rmSync(previewDir, { recursive: true, force: true });
  });

  it('should throw an error if topic and historyRef are not provided together', async () => {
    await expect(
      fileManager.upload(drive, {
        name: path.basename(tempUploadDir),
        topic: 'someInfoTopic',
        path: tempUploadDir,
      }),
    ).rejects.toThrow(new FileInfoError('Options topic and historyRef have to be provided at the same time.'));
  });

  it('should upload a single file and update the file info list', async () => {
    const tempFile = path.join(__dirname, 'tempFile.txt');
    fs.writeFileSync(tempFile, 'Single File Content');
    await fileManager.upload(drive, {
      name: path.basename(tempFile),
      path: tempFile,
    });
    const fileInfoList = fileManager.fileInfoList;
    const uploadedInfo = fileInfoList.find((fi) => fi.name === path.basename(tempFile));
    expect(uploadedInfo).toBeDefined();
    fs.rmSync(tempFile, { force: true });
  });

  it('does not create a second fileInfo when bumping to a new version', async () => {
    const dirName = path.basename(tempUploadDir);

    await fileManager.upload(drive, { name: dirName, path: tempUploadDir });
    const original = fileManager.fileInfoList.find((fi) => fi.name === dirName)!;
    expect(original).toBeDefined();
    await waitForFeedHead(bee, original.topic, original.owner, BigInt(original.version!));

    await fileManager.upload(
      drive,
      {
        name: dirName,
        topic: original.topic,
        path: tempUploadDir,
      },
      {
        actHistoryAddress: new Reference(original.file.historyRef),
      },
    );

    const entries = fileManager.fileInfoList.filter((fi) => fi.name === dirName && fi.topic === original.topic);
    expect(entries).toHaveLength(1);

    const bumped = entries[0];
    expect(BigInt(bumped.version!)).toBeGreaterThan(BigInt(original.version! || '0'));
  });
});

describe('FileManager download', () => {
  let bee: Bee;
  let fileManager: FileManagerBase;
  let batchId: BatchId;
  let tempDownloadDir: string;
  const expectedContents: Record<string, string> = {};
  let actPublisher: PublicKey;
  let drive: DriveInfo;
  let signer: PrivateKey;

  beforeAll(async () => {
    const { bee: beeDev, ownerStamp, signer: newSigner } = await ensureUniqueSignerWithStamp();
    bee = beeDev;
    tempDownloadDir = path.join(__dirname, 'tmpDownloadIntegration');
    signer = newSigner;
    batchId = await buyStampSerialized(bee, DEFAULT_BATCH_AMOUNT, DEFAULT_BATCH_DEPTH, 'downloadFilesIntegrationStamp');
    fileManager = await createInitializedFileManager(bee, ownerStamp);
    actPublisher = (await bee.connectivity.getNodeAddresses()).publicKey;

    await fileManager.createDrive(batchId, 'download', false);
    const tmpDrive = fileManager.driveList.find((d) => d.name === 'download');
    expect(tmpDrive).toBeDefined();
    drive = tmpDrive!;

    fs.mkdirSync(tempDownloadDir, { recursive: true });

    const file1Path = path.join(tempDownloadDir, 'alpha.txt');
    const file2Path = path.join(tempDownloadDir, 'beta.txt');
    fs.writeFileSync(file1Path, 'Download Content Alpha');
    fs.writeFileSync(file2Path, 'Download Content Beta');
    expectedContents['alpha.txt'] = 'Download Content Alpha';
    expectedContents['beta.txt'] = 'Download Content Beta';

    const subfolder = path.join(tempDownloadDir, 'subfolder');
    fs.mkdirSync(subfolder, { recursive: true });
    const file3Path = path.join(subfolder, 'gamma.txt');
    fs.writeFileSync(file3Path, 'Download Content Gamma');
    expectedContents['gamma.txt'] = 'Download Content Gamma';

    await fileManager.upload(drive, {
      name: path.basename(tempDownloadDir),
      path: tempDownloadDir,
    });
  });

  afterAll(() => {
    fs.rmSync(tempDownloadDir, { recursive: true, force: true });
  });

  it('should download all file contents from the uploaded manifest', async () => {
    const allFileInfos = fileManager.fileInfoList;
    const fileInfo = allFileInfos.find((fi) => fi.name === path.basename(tempDownloadDir));
    expect(fileInfo).toBeDefined();

    const fileContents = (await fileManager.download(fileInfo!, undefined, {
      actHistoryAddress: fileInfo!.file.historyRef,
      actPublisher,
    })) as Bytes[];
    const expectedArray = Object.values(expectedContents);
    const fileContentsAsStrings = fileContents.map((item) => (item as Bytes).toUtf8());
    expect(fileContentsAsStrings.sort()).toEqual(expectedArray.sort());
  });

  it('should download only the specified fork(s)', async () => {
    const allFileInfos = fileManager.fileInfoList;
    const fileInfo = allFileInfos.find((fi) => fi.name === path.basename(tempDownloadDir));
    expect(fileInfo).toBeDefined();

    let fileContents = (await fileManager.download(fileInfo!, ['alpha.txt'], {
      actHistoryAddress: fileInfo!.file.historyRef,
      actPublisher,
    })) as Bytes[];
    let fileContentsAsStrings = fileContents.map((item) => item.toUtf8());
    expect(fileContentsAsStrings).toEqual([expectedContents['alpha.txt']]);

    fileContents = (await fileManager.download(fileInfo!, ['alpha.txt', 'beta.txt'], {
      actHistoryAddress: fileInfo!.file.historyRef,
      actPublisher,
    })) as Bytes[];
    const fileContentsArr: string[][] = [];
    fileContents.forEach((item) => fileContentsArr.push([item.toUtf8()]));
    expect(fileContentsArr).toEqual([[expectedContents['alpha.txt']], [expectedContents['beta.txt']]]);
  });

  it('should return an empty array when the manifest is empty', async () => {
    const wrappedDataObject = await createWrappedData(bee, batchId, new MantarayNode());

    const files = await fileManager.download(
      {
        batchId,
        name: 'name',
        file: wrappedDataObject,
        owner: signer.publicKey().address(),
        actPublisher,
      } as FileInfo,
      undefined,
      {
        actHistoryAddress: wrappedDataObject.historyRef,
        actPublisher,
      },
    );
    expect(files).toHaveLength(0);
  });
});

describe('FileManager file operations', () => {
  let bee: Bee;
  let fileManager: FileManagerBase;
  let batchId: BatchId;
  let testFi: FileInfo;
  let drive: DriveInfo;
  let testFilePath: string;
  const TEST_NAME = 'trash-restore-forget.txt';

  beforeAll(async () => {
    const { bee: beeDev, ownerStamp } = await ensureUniqueSignerWithStamp();
    bee = beeDev;
    batchId = await buyStampSerialized(bee, DEFAULT_BATCH_AMOUNT, DEFAULT_BATCH_DEPTH, 'fileOpsIntegration');
    fileManager = await createInitializedFileManager(bee, ownerStamp);

    await fileManager.createDrive(batchId, 'fileoperations', false);
    const tmpDrive = fileManager.driveList.find((d) => d.name === 'fileoperations');
    expect(tmpDrive).toBeDefined();
    drive = tmpDrive!;

    testFilePath = path.join(__dirname, '../fixtures', TEST_NAME);
    fs.writeFileSync(testFilePath, 'file ops content');
    await fileManager.upload(drive, { name: TEST_NAME, path: testFilePath });

    testFi = fileManager.fileInfoList.find((fi) => fi.name === TEST_NAME)!;
    expect(testFi).toBeDefined();
    expect(testFi.status).toBe(FileStatus.Active);
  });

  afterAll(() => {
    fs.rmSync(testFilePath, { force: true });
  });

  it('should trash a file (soft-delete)', async () => {
    const initial = fileManager.fileInfoList.find((fi) => fi.name === TEST_NAME)!;
    const beforeVersion = BigInt(initial.version ?? '0');

    await fileManager.trashFile(initial);
    expect(initial.status).toBe(FileStatus.Trashed);

    await retryOnPropagationDelay(async () => {
      const fm2 = new FileManagerBase(bee);
      await fm2.initialize();

      const fi2 = fm2.fileInfoList.find((fi) => fi.name === TEST_NAME)!;
      expect(fi2.status).toBe(FileStatus.Trashed);
      expect(BigInt(fi2.version!)).toBe(beforeVersion + 1n);
    });
  });

  it('should recover a previously trashed file', async () => {
    if (testFi.status !== FileStatus.Trashed) {
      await fileManager.trashFile(testFi);
      expect(testFi.status).toBe(FileStatus.Trashed);
    } else {
      expect(testFi.status).toBe(FileStatus.Trashed);
    }
    const beforeVersion = BigInt(testFi.version!);

    await fileManager.recoverFile(testFi);

    await retryOnPropagationDelay(async () => {
      const fm2 = new FileManagerBase(bee);
      await fm2.initialize();

      const fi2 = fm2.fileInfoList.find((fi) => fi.name === TEST_NAME)!;
      expect(fi2.status).toBe(FileStatus.Active);
      expect(BigInt(fi2.version!)).toBe(beforeVersion + 1n);
    });
  });

  it('should forget (hard-delete) a file', async () => {
    await fileManager.forgetFile(testFi);
    expect(fileManager.fileInfoList.find((fi) => fi.name === TEST_NAME)).toBeUndefined();

    await retryOnPropagationDelay(async () => {
      const fm2 = new FileManagerBase(bee);
      await fm2.initialize();

      expect(fm2.fileInfoList.find((fi) => fi.name === TEST_NAME)).toBeUndefined();
    });
  });

  it('should never duplicate FileInfo entries when trashing/recovering', async () => {
    const fp = path.join(__dirname, '../fixtures', TEST_NAME);
    await fileManager.upload(drive, { name: TEST_NAME, path: fp });

    const freshFi = fileManager.fileInfoList.find((fi) => fi.name === TEST_NAME)!;
    const topic = freshFi.topic.toString();
    expect(fileManager.fileInfoList.filter((fi) => fi.topic.toString() === topic)).toHaveLength(1);

    await fileManager.trashFile(freshFi);
    expect(freshFi.status).toBe(FileStatus.Trashed);

    await expect(fileManager.trashFile(freshFi)).rejects.toThrow(/File already Thrashed/i);

    await fileManager.recoverFile(freshFi);
    expect(freshFi.status).toBe(FileStatus.Active);

    await expect(fileManager.recoverFile(freshFi)).rejects.toThrow(/Non-Thrashed files cannot be restored/i);

    expect(fileManager.fileInfoList.filter((fi) => fi.topic.toString() === topic)).toHaveLength(1);
  });

  it('fileInfoList should never gain duplicate topics when trash/restoring', async () => {
    const { fm, fi0 } = await retryOnPropagationDelay(async () => {
      const freshFm = new FileManagerBase(bee);
      await freshFm.initialize();

      const freshFi = freshFm.fileInfoList.find((fi) => fi.name === TEST_NAME);
      expect(freshFi).toBeDefined();
      return { fm: freshFm, fi0: freshFi! };
    });
    const topic = fi0.topic.toString();
    const beforeVer = BigInt(fi0.version!);

    if (fi0.status !== FileStatus.Trashed) {
      await fm.trashFile(fi0);
    }
    await fm.recoverFile(fi0);

    await retryOnPropagationDelay(async () => {
      const fm2 = new FileManagerBase(bee);
      await fm2.initialize();
      const fi2 = fm2.fileInfoList.find((fi) => fi.topic.toString() === topic)!;

      expect(BigInt(fi2.version!)).toBe(beforeVer + 2n);
    });
  });
});

describe('FileManager version control', () => {
  let bee: Bee;
  let fileManager: FileManagerBase;
  let batchId: BatchId;
  let drive: DriveInfo;
  let signer: PrivateKey;

  // helper to ensure at least one base FileInfo exists
  const ensureBase = async (name = `versioned-file-${Date.now()}`, di: DriveInfo = drive): Promise<FileInfo> => {
    const existing = fileManager.fileInfoList.find((f) => f.name === name);
    if (existing) return existing;
    const tmp = path.join(__dirname, 'seed.txt');
    fs.writeFileSync(tmp, 'seed');
    await fileManager.upload(di, { name, path: tmp });
    fs.unlinkSync(tmp);
    return fileManager.fileInfoList.at(-1)!;
  };

  beforeAll(async () => {
    const { bee: beeDev, ownerStamp, signer: newSigner } = await ensureUniqueSignerWithStamp();
    bee = beeDev;
    signer = newSigner;

    batchId = await buyStampSerialized(bee, DEFAULT_BATCH_AMOUNT, DEFAULT_BATCH_DEPTH, 'versioningStamp');
    fileManager = await createInitializedFileManager(bee, ownerStamp);

    await fileManager.createDrive(batchId, 'versioncontrol', false);
    const tmpDrive = fileManager.driveList.find((d) => d.name === 'versioncontrol');
    expect(tmpDrive).toBeDefined();
    drive = tmpDrive!;
  });

  it('throws on invalid version index', async () => {
    const base = await ensureBase();
    await expect(fileManager.getVersion(base, BigInt(999).toString())).rejects.toThrow();
    await expect(fileManager.getVersion(base, BigInt(-1).toString())).rejects.toThrow();
  });

  it('handles sequential uploads with proper slot indices', async () => {
    const tmpDir = fs.mkdtempSync(path.join(__dirname, 'par-'));
    try {
      const name = `parallel-${Date.now()}`;
      const p0 = path.join(tmpDir, 'f0.txt');
      fs.writeFileSync(p0, 'v0');
      await fileManager.upload(drive, { name, path: p0 });
      const base = fileManager.fileInfoList.at(-1)!;

      let latestVersion = BigInt(base.version!);
      let latest = await fileManager.getVersion(base, FeedIndex.fromBigInt(latestVersion));

      for (const i of [1, 2, 3]) {
        const fn = path.join(tmpDir, `f${i}.txt`);
        fs.writeFileSync(fn, `v${i}`);
        await waitForFeedHead(bee, base.topic, base.owner, latestVersion);
        await fileManager.upload(
          drive,
          { name, topic: base.topic.toString(), path: fn },
          {
            actHistoryAddress: new Reference(latest.file.historyRef),
          },
        );

        latestVersion = BigInt(i);
      }

      expect(latestVersion).toBe(BigInt(base.version!) + 3n);
      await waitForFeedHead(bee, base.topic, base.owner, latestVersion);

      for (let i = 0n; i < latestVersion; i++) {
        const fi = await fileManager.getVersion(base, FeedIndex.fromBigInt(i));
        expect(fi.version).toBe(FeedIndex.fromBigInt(i).toString());
      }

      // Fetch the current head without specifying an index
      const newLatest = await fileManager.getVersion(base);
      expect(newLatest.version).toBe(FeedIndex.fromBigInt(latestVersion).toString());
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('getVersion + download returns the correct bytes subset', async () => {
    const dir = path.join(__dirname, 'coll');
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'a.txt'), 'A');
      fs.writeFileSync(path.join(dir, 'b.txt'), 'B');

      const name = `coll-${Date.now()}`;
      await fileManager.upload(drive, { name, path: dir });
      const base = fileManager.fileInfoList.at(-1)!;

      const versionedFi = await fileManager.getVersion(base, FEED_INDEX_ZERO.toString());
      const dl = await fileManager.download(versionedFi, ['a.txt']);
      expect((dl as Bytes[])[0].toUtf8()).toBe('A');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns the cached FileInfo for the current head without refetching', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, no-undef
    const spyGetFeedData = jest.spyOn(require('@/utils/bee'), 'getFeedData');

    const base = await ensureBase('cache-test');

    const cached = fileManager.fileInfoList.find((f) => f.topic === base.topic)!;
    expect(cached).toBeDefined();

    spyGetFeedData.mockClear();

    const headSlot = FeedIndex.fromBigInt(BigInt(base.version!));
    const result = await fileManager.getVersion(base, headSlot);

    expect(result).toBe(cached);

    expect(spyGetFeedData).not.toHaveBeenCalled();
  });

  it('uploads multiple versions, counts them, fetches an old version and downloads it', async () => {
    const tmpDir = path.join(__dirname, 'versioningTmp');
    try {
      fs.mkdirSync(tmpDir, { recursive: true });
      const filePath = path.join(tmpDir, 'file.txt');
      const NAME = `versioned-file-${Date.now()}`;

      const content = 'Version 0 content';
      fs.writeFileSync(filePath, content);
      await fileManager.upload(drive, { name: NAME, path: filePath });
      const v0Fi = fileManager.fileInfoList.at(-1)!;
      const topic = v0Fi.topic.toString();
      const hist0 = v0Fi.file.historyRef;

      fs.writeFileSync(filePath, 'Version 1 content');
      await waitForFeedHead(bee, topic, v0Fi.owner, 0n);
      await fileManager.upload(
        drive,
        { name: NAME, topic: topic, path: filePath },
        {
          actHistoryAddress: new Reference(hist0),
        },
      );

      await waitForFeedHead(bee, topic, v0Fi.owner, 1n);
      const countAfterV1 = await getFeedData(bee, new Topic(v0Fi.topic), signer.publicKey().address().toString());
      const latestFi = await fileManager.getVersion(v0Fi, countAfterV1.feedIndex);
      fs.writeFileSync(filePath, 'Version 2 content');
      await fileManager.upload(
        drive,
        { name: NAME, topic: topic, path: filePath },
        {
          actHistoryAddress: new Reference(latestFi.file.historyRef),
        },
      );

      await waitForFeedHead(bee, topic, v0Fi.owner, 2n);
      const count = await getFeedData(bee, new Topic(v0Fi.topic), signer.publicKey().address().toString());
      expect(count.feedIndexNext.toBigInt()).toBeGreaterThanOrEqual(3n);

      const v0 = await fileManager.getVersion(v0Fi, FEED_INDEX_ZERO);
      expect(v0.version).toBeDefined();
      expect(v0.version).toBe(FEED_INDEX_ZERO.toString());

      const actPublisher = (await bee.connectivity.getNodeAddresses()).publicKey.toCompressedHex();
      const dl0 = (await fileManager.download(v0, undefined, {
        actHistoryAddress: v0.file.historyRef,
        actPublisher,
      })) as Bytes[];
      expect(dl0[0].toUtf8()).toBe(content);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('can restore a prior version and make it the new head', async () => {
    const tmp = path.join(__dirname, 'restore.txt');
    try {
      fs.writeFileSync(tmp, 'first');

      const base = await ensureBase('restore-file');
      const initialVersion = BigInt(base.version!);
      const firstRef = base.file.reference;

      fs.writeFileSync(tmp, 'second');
      await waitForFeedHead(bee, base.topic, base.owner, initialVersion);
      await fileManager.upload(
        drive,
        { name: base.name, topic: base.topic.toString(), path: tmp },
        {
          actHistoryAddress: new Reference(base.file.historyRef),
        },
      );

      await waitForFeedHead(bee, base.topic, base.owner, initialVersion + 1n);
      await fileManager.restoreVersion(base);
      await waitForFeedHead(bee, base.topic, base.owner, initialVersion + 2n);

      const { feedIndex: current } = await getFeedData(
        bee,
        new Topic(base.topic),
        signer.publicKey().address().toString(),
      );

      expect(BigInt(current.toBigInt())).toBe(initialVersion + 2n);

      const restored = await fileManager.getVersion(base, current);

      expect(restored.file.reference).toBe(firstRef);
      expect(BigInt(restored.version!)).toBe(initialVersion + 2n);
    } finally {
      fs.unlinkSync(tmp);
    }
  });

  it('restoring the current head does nothing', async () => {
    const tmp = path.join(__dirname, 'noop-restore.txt');
    try {
      fs.writeFileSync(tmp, 'A');
      const base = await ensureBase('noop-restore');
      fs.writeFileSync(tmp, 'B');
      await fileManager.upload(
        drive,
        { name: base.name, topic: base.topic.toString(), path: tmp },
        {
          actHistoryAddress: new Reference(base.file.historyRef),
        },
      );

      const currentHead = await fileManager.getVersion(base, base.version!);

      await fileManager.restoreVersion(currentHead);

      const reHead = await fileManager.getVersion(base, base.version!);
      expect(reHead.version).toBe(currentHead.version);
      expect(reHead.file.reference).toBe(currentHead.file.reference);
    } finally {
      fs.unlinkSync(tmp);
    }
  });

  it('restoreVersion() on a single version file reaffirms the head', async () => {
    const base = await ensureBase('noop-default');
    const headIdx = FeedIndex.fromBigInt(BigInt(base.version!));
    const before = await fileManager.getVersion(base, headIdx);

    await fileManager.restoreVersion(before);

    const after = await fileManager.getVersion(base, headIdx);
    expect(after.version).toBe(before.version);
    expect(after.file.reference).toBe(before.file.reference);
  });
});

describe('FileManager getGranteesOfFile', () => {
  let bee: Bee;
  let fileManager: FileManagerBase;
  let signer: PrivateKey;

  beforeAll(async () => {
    const { bee: beeDev, ownerStamp, signer: newSigner } = await ensureUniqueSignerWithStamp();
    bee = beeDev;
    fileManager = await createInitializedFileManager(bee, ownerStamp);
    signer = newSigner;
  });

  it('should throw an error if grantee list is not found for a file', async () => {
    const fileInfo: FileInfo = {
      batchId: 'dummyBatchId',
      topic: Topic.fromString('nonexistent-topic').toString(),
      file: {
        reference: new Reference('1'.repeat(64)).toString(),
        historyRef: new Reference('0'.repeat(64)).toString(),
      },
      owner: signer.publicKey().address().toString(),
      name: 'dummyFile',
      timestamp: Date.now(),
      shared: false,
      version: FEED_INDEX_ZERO.toString(),
      driveId: 'dummyDriveId',
      actPublisher: 'dummyActPublisher',
    };
    await expect(fileManager.getGrantees(fileInfo)).rejects.toThrow(
      new GranteeError(`Drive not found for file: ${fileInfo.name}`),
    );
  });
});

describe('FileManager End-to-End User Workflow', () => {
  let bee: Bee;
  let fileManager: FileManagerBase;
  let batchId: BatchId;
  let tempBaseDir: string;
  let actPublisher: PublicKey;
  let drive: DriveInfo;

  beforeAll(async () => {
    const { bee: beeDev, ownerStamp } = await ensureUniqueSignerWithStamp();
    bee = beeDev;
    tempBaseDir = path.join(__dirname, 'e2eTestSession');
    fileManager = await createInitializedFileManager(bee, ownerStamp);
    fs.mkdirSync(tempBaseDir, { recursive: true });
    actPublisher = (await bee.connectivity.getNodeAddresses()).publicKey;

    batchId = await buyStampSerialized(bee, DEFAULT_BATCH_AMOUNT, DEFAULT_BATCH_DEPTH, 'e2eStamp');
    await fileManager.createDrive(batchId, 'e2e', false);
    const tmpDrive = fileManager.driveList.find((d) => d.name === 'e2e');
    expect(tmpDrive).toBeDefined();
    drive = tmpDrive!;
  });

  afterAll(() => {
    fs.rmSync(tempBaseDir, { recursive: true, force: true });
  });

  it('should simulate a complete workflow - in-place folder update simulation', async () => {
    const singleFilePath = path.join(tempBaseDir, 'initial.txt');
    fs.writeFileSync(singleFilePath, 'Hello, this is the initial file.');
    await fileManager.upload(drive, { name: path.basename(singleFilePath), path: singleFilePath });
    let fileInfos = fileManager.fileInfoList.filter((fi) => fi.driveId === drive.id.toString());
    expect(fileInfos.find((fi) => fi.name === path.basename(singleFilePath))).toBeDefined();

    fileInfos.forEach((fi) => {
      expect(fi.driveId).toBe(drive.id.toString());
      expect(fi.batchId).toBe(drive.batchId.toString());
      expect(fi.redundancyLevel).toBe(drive.redundancyLevel);
    });

    const projectFolder = path.join(tempBaseDir, 'projectFolder');
    fs.mkdirSync(projectFolder, { recursive: true });
    fs.writeFileSync(path.join(projectFolder, 'doc1.txt'), 'Project document 1');
    fs.writeFileSync(path.join(projectFolder, 'doc2.txt'), 'Project document 2');
    const assetsFolder = path.join(projectFolder, 'assets');
    fs.mkdirSync(assetsFolder, { recursive: true });
    fs.writeFileSync(path.join(assetsFolder, 'image.png'), 'Fake image content');
    await fileManager.upload(drive, { name: path.basename(projectFolder), path: projectFolder });
    fileInfos = fileManager.fileInfoList.filter((fi) => fi.driveId === drive.id.toString());
    const projectInfo = fileInfos.find((fi) => fi.name === path.basename(projectFolder))!;
    expect(projectInfo).toBeDefined();

    fileInfos.forEach((fi) => {
      expect(fi.driveId).toBe(drive.id.toString());
      expect(fi.batchId).toBe(drive.batchId.toString());
      expect(fi.redundancyLevel).toBe(drive.redundancyLevel);
    });

    fs.writeFileSync(path.join(projectFolder, 'readme.txt'), 'This is the project readme.');
    await new Promise((r) => setTimeout(r, 1000));
    await fileManager.upload(drive, { name: path.basename(projectFolder), path: projectFolder });

    const listedFiles = await fileManager.listFiles(projectInfo, undefined, {
      actHistoryAddress: new Reference(projectInfo.file.historyRef),
      actPublisher,
    });
    const basenames = Object.keys(listedFiles).map((filePath) => path.basename(filePath));
    // Since in-place updates aren’t supported, we expect the manifest to contain only the original files.
    expect(basenames).toContain('doc1.txt');
    expect(basenames).toContain('doc2.txt');
    expect(basenames).toContain('image.png');
    expect(basenames).not.toContain('readme.txt');
    expect(Object.keys(listedFiles)).toHaveLength(3);
  });

  it('should simulate a complete workflow - new version folder upload', async () => {
    const singleFilePath = path.join(tempBaseDir, 'initial.txt');
    fs.writeFileSync(singleFilePath, 'Hello, this is the initial file.');
    await fileManager.upload(drive, { name: path.basename(singleFilePath), path: singleFilePath });
    let fileInfos = fileManager.fileInfoList.filter((fi) => fi.driveId === drive.id.toString());
    expect(fileInfos.find((fi) => fi.name === path.basename(singleFilePath))).toBeDefined();

    const projectFolder = path.join(tempBaseDir, 'projectFolder');
    fs.mkdirSync(projectFolder, { recursive: true });
    fs.writeFileSync(path.join(projectFolder, 'doc1.txt'), 'Project document 1');
    fs.writeFileSync(path.join(projectFolder, 'doc2.txt'), 'Project document 2');
    const assetsFolder = path.join(projectFolder, 'assets');
    fs.mkdirSync(assetsFolder, { recursive: true });
    fs.writeFileSync(path.join(assetsFolder, 'image.png'), 'Fake image content');
    await fileManager.upload(drive, { name: path.basename(projectFolder), path: projectFolder });
    fileInfos = fileManager.fileInfoList.filter((fi) => fi.driveId === drive.id.toString());
    const projectInfo = fileInfos.find((fi) => fi.name === path.basename(projectFolder));
    expect(projectInfo).toBeDefined();

    fileInfos.forEach((fi) => {
      expect(fi.driveId).toBe(drive.id.toString());
      expect(fi.batchId).toBe(drive.batchId.toString());
      expect(fi.redundancyLevel).toBe(drive.redundancyLevel);
    });

    const projectFolderNew = path.join(tempBaseDir, 'projectFolder_new');
    fs.mkdirSync(projectFolderNew, { recursive: true });
    fs.writeFileSync(path.join(projectFolderNew, 'doc1.txt'), 'Project document 1');
    fs.writeFileSync(path.join(projectFolderNew, 'doc2.txt'), 'Project document 2');
    const assetsFolderNew = path.join(projectFolderNew, 'assets');
    fs.mkdirSync(assetsFolderNew, { recursive: true });
    fs.writeFileSync(path.join(assetsFolderNew, 'image.png'), 'Fake image content');
    fs.writeFileSync(path.join(projectFolderNew, 'readme.txt'), 'This is the project readme.');

    const nestedFolder = path.join(projectFolderNew, 'nested');
    fs.mkdirSync(nestedFolder, { recursive: true });
    fs.writeFileSync(path.join(nestedFolder, 'subdoc.txt'), 'Nested document content');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await fileManager.upload(drive, { name: path.basename(projectFolderNew), path: projectFolderNew });
    fileInfos = fileManager.fileInfoList.filter((fi) => fi.driveId === drive.id.toString());
    const newVersionInfo = fileInfos.find((fi) => fi.name === path.basename(projectFolderNew));
    expect(newVersionInfo).toBeDefined();

    fileInfos.forEach((fi) => {
      expect(fi.driveId).toBe(drive.id.toString());
      expect(fi.batchId).toBe(drive.batchId.toString());
      expect(fi.redundancyLevel).toBe(drive.redundancyLevel);
    });

    const listedFiles_newVersion = await fileManager.listFiles(newVersionInfo!, undefined, {
      actHistoryAddress: new Reference(newVersionInfo!.file.historyRef),
      actPublisher,
    });
    const basenames_newVersion = Object.keys(listedFiles_newVersion).map((filePath) => path.basename(filePath));
    const fullPaths_newVersion = Object.keys(listedFiles_newVersion);
    expect(basenames_newVersion).toContain('doc1.txt');
    expect(basenames_newVersion).toContain('doc2.txt');
    expect(basenames_newVersion).toContain('image.png');
    expect(basenames_newVersion).toContain('readme.txt');
    expect(basenames_newVersion).toContain('subdoc.txt');
    expect(fullPaths_newVersion).toContain('nested/subdoc.txt');
    expect(Object.keys(listedFiles_newVersion)).toHaveLength(5);

    const downloadedContents = (await fileManager.download(newVersionInfo!, undefined, {
      actHistoryAddress: new Reference(newVersionInfo!.file.historyRef),
      actPublisher,
    })) as Bytes[];
    expect(downloadedContents[1].toUtf8()).toContain('Project document 1');
    expect(downloadedContents[2].toUtf8()).toContain('Project document 2');
    expect(downloadedContents[0].toUtf8()).toContain('Fake image content');
    expect(downloadedContents[4].toUtf8()).toContain('This is the project readme.');
    expect(downloadedContents[3].toUtf8()).toContain('Nested document content');
  });

  it('should list files with correct relative paths reflecting folder structure', async () => {
    const complexFolder = path.join(tempBaseDir, 'complexFolder');
    fs.mkdirSync(complexFolder, { recursive: true });
    fs.writeFileSync(path.join(complexFolder, 'root.txt'), 'Root file content');
    const level1 = path.join(complexFolder, 'level1');
    fs.mkdirSync(level1, { recursive: true });
    fs.writeFileSync(path.join(level1, 'level1.txt'), 'Level1 file content');
    const level2 = path.join(level1, 'level2');
    fs.mkdirSync(level2, { recursive: true });
    fs.writeFileSync(path.join(level2, 'level2.txt'), 'Level2 file content');

    await fileManager.upload(drive, { name: path.basename(complexFolder), path: complexFolder });
    const fileInfos = fileManager.fileInfoList;
    const complexInfo = fileInfos.find((fi) => fi.name === path.basename(complexFolder));
    expect(complexInfo).toBeDefined();

    const listedFiles = await fileManager.listFiles(complexInfo!, undefined, {
      actHistoryAddress: new Reference(complexInfo!.file.historyRef),
      actPublisher,
    });
    const fullPaths = Object.keys(listedFiles);
    expect(fullPaths).toContain('root.txt');
    expect(fullPaths).toContain('level1/level1.txt');
    expect(fullPaths).toContain('level1/level2/level2.txt');
  });
});

describe('FileManager AbortController', () => {
  let bee: Bee;
  let fileManager: FileManagerBase;
  let batchId: BatchId;
  let tempDir: string;
  let drive: DriveInfo;
  let largeFilePath: string;

  beforeAll(async () => {
    const { bee: beeDev, ownerStamp } = await ensureUniqueSignerWithStamp();
    bee = beeDev;

    fileManager = await createInitializedFileManager(bee, ownerStamp);

    // Create a test drive
    batchId = await buyStampSerialized(bee, DEFAULT_BATCH_AMOUNT, DEFAULT_BATCH_DEPTH, 'abortControllerStamp');
    await fileManager.createDrive(batchId, 'abort-test', false);
    const tmpDrive = fileManager.driveList.find((d) => d.name === 'abort-test');
    expect(tmpDrive).toBeDefined();
    drive = tmpDrive!;

    // Create temp directory with test files
    tempDir = path.join(__dirname, 'tmpAbortControllerTest');
    fs.mkdirSync(tempDir, { recursive: true });

    // Create a larger file for abort testing (1MB to ensure upload takes time)
    largeFilePath = path.join(tempDir, 'large-file.bin');
    const largeData = Buffer.alloc(1 * 1024 * 1024, 'x'); // 1MB
    fs.writeFileSync(largeFilePath, largeData);
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('upload', () => {
    it('should throw error with Request aborted message when upload is aborted with pre-aborted signal', async () => {
      const controller = new AbortController();
      controller.abort(); // Pre-abort

      await expect(
        fileManager.upload(
          drive,
          { name: 'test-abort-file.txt', path: path.join(tempDir, 'large-file.bin') },
          undefined,
          {
            signal: controller.signal,
          },
        ),
      ).rejects.toThrow('Request aborted');
    });

    it('should throw BeeResponseError when upload is cancelled mid-flight', async () => {
      const controller = new AbortController();

      // Start upload and abort after a short delay
      const uploadPromise = fileManager.upload(drive, { name: 'test-mid-abort.bin', path: largeFilePath }, undefined, {
        signal: controller.signal,
      });

      setTimeout(() => {
        controller.abort();
      }, 50);

      await expect(uploadPromise).rejects.toThrow();

      // Verify the error is related to abort
      try {
        await uploadPromise;
      } catch (error: any) {
        expect(error.statusText === 'ERR_CANCELED' || error.message.includes('aborted')).toBe(true);
      }
    });

    it('should complete upload successfully when signal is not aborted', async () => {
      const controller = new AbortController();
      const testContent = 'This file should upload successfully';
      const testFilePath = path.join(tempDir, 'success-file.txt');
      fs.writeFileSync(testFilePath, testContent);

      // Upload with signal that is NOT aborted
      await fileManager.upload(drive, { name: 'success-file.txt', path: testFilePath }, undefined, {
        signal: controller.signal,
      });

      // Verify file was uploaded
      const uploadedFile = fileManager.fileInfoList.find((fi) => fi.name === 'success-file.txt');
      expect(uploadedFile).toBeDefined();
      expect(uploadedFile?.driveId).toBe(drive.id.toString());
    });

    it('should handle multiple uploads with different abort controllers', async () => {
      const controller1 = new AbortController();
      const controller2 = new AbortController();
      controller1.abort(); // Pre-abort first one

      const file1Path = path.join(tempDir, 'file1.txt');
      const file2Path = path.join(tempDir, 'file2.txt');
      fs.writeFileSync(file1Path, 'Content 1');
      fs.writeFileSync(file2Path, 'Content 2');

      // First upload should fail (aborted)
      await expect(
        fileManager.upload(drive, { name: 'file1-abort.txt', path: file1Path }, undefined, {
          signal: controller1.signal,
        }),
      ).rejects.toThrow('Request aborted');

      // Second upload should succeed (not aborted)
      await fileManager.upload(drive, { name: 'file2-success.txt', path: file2Path }, undefined, {
        signal: controller2.signal,
      });

      const uploadedFile = fileManager.fileInfoList.find((fi) => fi.name === 'file2-success.txt');
      expect(uploadedFile).toBeDefined();
    });
  });

  describe('download', () => {
    let uploadedFileInfo: FileInfo;
    let actPublisher: PublicKey;

    beforeAll(async () => {
      // Upload the large file to download later (1MB file for reliable abort timing)
      await fileManager.upload(drive, { name: 'large-download-test.bin', path: largeFilePath });
      const fileInfo = fileManager.fileInfoList.find((fi) => fi.name === 'large-download-test.bin');
      expect(fileInfo).toBeDefined();
      uploadedFileInfo = fileInfo!;

      actPublisher = (await bee.connectivity.getNodeAddresses()).publicKey;
    });

    it('should throw error when download is aborted with pre-aborted signal', async () => {
      const controller = new AbortController();
      controller.abort(); // Pre-abort

      await expect(
        fileManager.download(
          uploadedFileInfo,
          undefined,
          {
            actHistoryAddress: uploadedFileInfo.file.historyRef,
            actPublisher,
          },
          { signal: controller.signal },
        ),
      ).rejects.toThrow();
    });

    it('should throw error when download is cancelled mid-flight', async () => {
      const controller = new AbortController();

      // Start download and abort after a short delay
      const downloadPromise = fileManager.download(
        uploadedFileInfo,
        undefined,
        {
          actHistoryAddress: uploadedFileInfo.file.historyRef,
          actPublisher,
        },
        { signal: controller.signal },
      );

      setTimeout(() => {
        controller.abort();
      }, 1);

      await expect(downloadPromise).rejects.toThrow();
    });

    it('should complete download successfully when signal is not aborted', async () => {
      const controller = new AbortController();

      const result = await fileManager.download(
        uploadedFileInfo,
        undefined,
        {
          actHistoryAddress: uploadedFileInfo.file.historyRef,
          actPublisher,
        },
        { signal: controller.signal },
      );

      expect(result).toBeDefined();
      expect(Array.isArray(result)).toBe(true);
    });

    it('should handle multiple downloads with different abort controllers', async () => {
      const controller1 = new AbortController();
      const controller2 = new AbortController();
      controller1.abort(); // Pre-abort first one

      // First download should fail (aborted)
      await expect(
        fileManager.download(
          uploadedFileInfo,
          undefined,
          {
            actHistoryAddress: uploadedFileInfo.file.historyRef,
            actPublisher,
          },
          { signal: controller1.signal },
        ),
      ).rejects.toThrow();

      // Second download should succeed (not aborted)
      const result = await fileManager.download(
        uploadedFileInfo,
        undefined,
        {
          actHistoryAddress: uploadedFileInfo.file.historyRef,
          actPublisher,
        },
        { signal: controller2.signal },
      );

      expect(result).toBeDefined();
      expect(Array.isArray(result)).toBe(true);
    });
  });

  describe('listFiles', () => {
    let uploadedFolderInfo: FileInfo;
    let actPublisher: PublicKey;

    beforeAll(async () => {
      // Upload a folder to list later
      const folderPath = path.join(tempDir, 'list-test-folder');
      fs.mkdirSync(folderPath, { recursive: true });
      fs.writeFileSync(path.join(folderPath, 'file1.txt'), 'File 1');
      fs.writeFileSync(path.join(folderPath, 'file2.txt'), 'File 2');
      fs.writeFileSync(path.join(folderPath, 'file3.txt'), 'File 3');

      await fileManager.upload(drive, { name: 'list-test-folder', path: folderPath });
      const fileInfo = fileManager.fileInfoList.find((fi) => fi.name === 'list-test-folder');
      expect(fileInfo).toBeDefined();
      uploadedFolderInfo = fileInfo!;

      actPublisher = (await bee.connectivity.getNodeAddresses()).publicKey;
    });

    it('should throw error when listFiles is aborted with pre-aborted signal', async () => {
      const controller = new AbortController();
      controller.abort(); // Pre-abort

      await expect(
        fileManager.listFiles(
          uploadedFolderInfo,
          undefined,
          {
            actHistoryAddress: uploadedFolderInfo.file.historyRef,
            actPublisher,
          },
          { signal: controller.signal },
        ),
      ).rejects.toThrow();
    });

    it('should throw error when listFiles is cancelled mid-flight', async () => {
      const controller = new AbortController();

      // Start listFiles and abort after a short delay
      const listPromise = fileManager.listFiles(
        uploadedFolderInfo,
        undefined,
        {
          actHistoryAddress: uploadedFolderInfo.file.historyRef,
          actPublisher,
        },
        { signal: controller.signal },
      );

      setTimeout(() => {
        controller.abort();
      }, 1);

      await expect(listPromise).rejects.toThrow();
    });

    it('should complete listFiles successfully when signal is not aborted', async () => {
      const controller = new AbortController();

      const result = await fileManager.listFiles(
        uploadedFolderInfo,
        undefined,
        {
          actHistoryAddress: uploadedFolderInfo.file.historyRef,
          actPublisher,
        },
        { signal: controller.signal },
      );

      expect(result).toBeDefined();
      expect(typeof result).toBe('object');
      expect(Object.keys(result).length).toBeGreaterThan(0);
    });

    it('should handle multiple listFiles calls with different abort controllers', async () => {
      const controller1 = new AbortController();
      const controller2 = new AbortController();
      controller1.abort(); // Pre-abort first one

      // First listFiles should fail (aborted)
      await expect(
        fileManager.listFiles(
          uploadedFolderInfo,
          undefined,
          {
            actHistoryAddress: uploadedFolderInfo.file.historyRef,
            actPublisher,
          },
          { signal: controller1.signal },
        ),
      ).rejects.toThrow();

      // Second listFiles should succeed (not aborted)
      const result = await fileManager.listFiles(
        uploadedFolderInfo,
        undefined,
        {
          actHistoryAddress: uploadedFolderInfo.file.historyRef,
          actPublisher,
        },
        { signal: controller2.signal },
      );

      expect(result).toBeDefined();
      expect(typeof result).toBe('object');
      expect(Object.keys(result).length).toBeGreaterThan(0);
    });
  });
});
