import {
  ActReference,
  BatchId,
  Bee,
  BeeRequestOptions,
  CollectionUploadOptions,
  FileUploadOptions,
  Reference,
  UploadResult,
} from '@ethersphere/bee-js';

import { DriveInfo, NodeUploadOptions } from '../types';
import { ReferenceWithHistory, WrappedUploadResult } from '../types/utils';
import { FileError } from '../utils/errors';

async function uploadNode(
  bee: Bee,
  batchId: string | BatchId,
  nodeOptions: NodeUploadOptions,
  uploadOptions?: FileUploadOptions | CollectionUploadOptions,
  requestOptions?: BeeRequestOptions,
): Promise<UploadResult<ActReference>> {
  const plainUploadOptions = { ...uploadOptions, act: false, actHistoryAddress: undefined };
  const uploadFilesRes = await uploadFileOrDirectory(
    bee,
    new BatchId(batchId),
    nodeOptions.path,
    plainUploadOptions,
    requestOptions,
  );

  let uploadPreviewRes: UploadResult<Reference | ActReference> | undefined;

  if (nodeOptions.previewPath) {
    uploadPreviewRes = await uploadFileOrDirectory(
      bee,
      new BatchId(batchId),
      nodeOptions.previewPath,
      plainUploadOptions,
      requestOptions,
    );
  }

  const wrappedData: WrappedUploadResult = {
    uploadFilesRes: uploadFilesRes.reference.toString(),
    uploadPreviewRes: uploadPreviewRes?.reference.toString(),
  };

  return await bee.data.upload(batchId, JSON.stringify(wrappedData), { ...uploadOptions, act: true }, requestOptions);
}

async function uploadFileOrDirectory(
  bee: Bee,
  batchId: BatchId,
  resolvedPath: string,
  uploadOptions?: CollectionUploadOptions | FileUploadOptions,
  requestOptions?: BeeRequestOptions,
): Promise<UploadResult<Reference | ActReference>> {
  const { isDir } = await import('../utils/fs/fs.node');
  const isPathDir = await isDir(resolvedPath);

  if (isPathDir) {
    return uploadDirectory(bee, batchId, resolvedPath, uploadOptions as CollectionUploadOptions, requestOptions);
  }

  return uploadFile(bee, batchId, resolvedPath, uploadOptions as FileUploadOptions, requestOptions);
}

async function uploadFile(
  bee: Bee,
  batchId: BatchId,
  resolvedPath: string,
  uploadOptions?: FileUploadOptions,
  requestOptions?: BeeRequestOptions,
): Promise<UploadResult<Reference | ActReference>> {
  try {
    const { readFile } = await import('../utils/fs/fs.node');
    const { data, name, contentType } = await readFile(resolvedPath);

    return await bee.file.upload(
      batchId,
      data,
      name,
      {
        ...uploadOptions,
        contentType: contentType,
      },
      requestOptions,
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    throw new FileError(`Failed to upload file ${resolvedPath}: ${error}`);
  }
}

async function uploadDirectory(
  bee: Bee,
  batchId: BatchId,
  resolvedPath: string,
  uploadOptions?: CollectionUploadOptions,
  requestOptions?: BeeRequestOptions,
): Promise<UploadResult<Reference | ActReference>> {
  try {
    return await bee.collection.uploadFromDirectory(batchId, resolvedPath, uploadOptions, requestOptions);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    throw new FileError(`Failed to upload directory ${resolvedPath}: ${error}`);
  }
}

export async function processUploadNode(
  bee: Bee,
  driveInfo: DriveInfo,
  nodeOptions: NodeUploadOptions,
  uploadOptions?: FileUploadOptions | CollectionUploadOptions,
  requestOptions?: BeeRequestOptions,
): Promise<ReferenceWithHistory> {
  if (!nodeOptions.path) {
    throw new Error('File path is required.');
  }

  const uploadResult = await uploadNode(bee, driveInfo.batchId, nodeOptions, uploadOptions, requestOptions);

  return {
    reference: uploadResult.reference.toString(),
    historyRef: uploadResult.historyAddress.getOrThrow().toString(),
  } as ReferenceWithHistory;
}
