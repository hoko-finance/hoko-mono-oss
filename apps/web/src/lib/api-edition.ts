import type { ApiEdition } from './api-edition-types';

/**
 * Request-layer seam · open-source edition (#900, epic #891): adds no request
 * headers; init is returned as is. `oss:export` overwrites the sibling
 * api-edition.ts with this file; shape in api-edition-types.ts.
 */
export const withEditionHeaders: ApiEdition['withEditionHeaders'] = (init) =>
  init;
