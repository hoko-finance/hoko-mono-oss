import type { CloudRoutesSeam } from './cloud-seam-types';

/**
 * Edition route seam · open-source edition (#899, epic #891): mounts nothing.
 *
 * On `oss:export` this file overwrites cloud-routes.ts (the hosted
 * implementation) in the same directory, and the hosted-only path groups all
 * fall through to 404 on the open-source api. The export shape must match
 * cloud-routes.ts (`CloudRoutesSeam`), checked by cloud/seams.test.ts.
 */
export const registerCloudRoutes: CloudRoutesSeam['registerCloudRoutes'] =
  () => {};
