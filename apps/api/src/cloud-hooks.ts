import type { CloudHooks } from './cloud-seam-types';

/**
 * Edition hooks · open-source edition (#899, epic #891): every hook is a
 * no-op.
 *
 * On `oss:export` this file overwrites cloud-hooks.ts (the hosted
 * implementation) in the same directory. So creating a user writes only
 * privyDid, credential check results are returned as is, binding and asset
 * refresh write no extra columns and block nothing extra, and no side-channel
 * collection happens.
 *
 * The export shape must match cloud-hooks.ts (`CloudHooks`, see
 * cloud-seam-types.ts); in the private repo this file also goes through
 * typecheck and is cross-checked by cloud/seams.test.ts. Importing `cloud/`
 * here is **forbidden** (Biome enforces it): that directory doesn't exist in
 * the export artifact at all.
 */
export const newUserValues = ((privyDid: string) => ({
  privyDid,
})) satisfies CloudHooks['newUserValues'];

export const enrichBindCheck: CloudHooks['enrichBindCheck'] = async (
  _req,
  check,
) => check;

export const enrichRefreshedCheck: CloudHooks['enrichRefreshedCheck'] = (
  _exchange,
  check,
) => check;

export const boundAccountValues: CloudHooks['boundAccountValues'] = () => ({});

export const refreshedAccountValues: CloudHooks['refreshedAccountValues'] =
  () => ({});

export const bindRefusal: CloudHooks['bindRefusal'] = async () => null;

export const bindRefusalLocked: CloudHooks['bindRefusalLocked'] = async () =>
  null;

export const onAccountBoundLocked: CloudHooks['onAccountBoundLocked'] =
  async () => 0;

export const collectUserSignals: CloudHooks['collectUserSignals'] =
  async () => {};

export const collectDailyUserSignals: CloudHooks['collectDailyUserSignals'] =
  async () => {};

export const accountDeletionOffered: CloudHooks['accountDeletionOffered'] = false;

export const accountDeletionPreview: CloudHooks['accountDeletionPreview'] =
  async () => null;

export const onAccountDeletion: CloudHooks['onAccountDeletion'] =
  async () => {};
