// The import rewriting in scripts/ui-add.ts (#229): shadcn registry output
// must be brought back to @hoko/ui's conventions — the `cn` package replaced
// with this package's lib/utils, and self-references inside the package
// replaced with relative paths.
import { describe, expect, test } from 'bun:test';
import { rewriteImports } from '../scripts/ui-add';

describe('rewriteImports', () => {
  test('`cn` moves back into lib/utils (upstream registry style since 2026-09)', () => {
    const src = 'import * as React from "react"\nimport { cn } from "cn"\n';
    expect(rewriteImports(src, 'components/separator.tsx')).toBe(
      'import * as React from "react"\nimport { cn } from "../lib/utils"\n',
    );
  });

  test('in-package aliases are rewritten to paths relative to the directory of the file', () => {
    const src = [
      "import { Button } from '@hoko/ui/components/button';",
      "import { cn } from '@hoko/ui/lib/utils';",
      "import { useMobile } from '@hoko/ui/hooks/use-mobile';",
    ].join('\n');
    expect(rewriteImports(src, 'components/sidebar.tsx')).toBe(
      [
        "import { Button } from './button';",
        "import { cn } from '../lib/utils';",
        "import { useMobile } from '../hooks/use-mobile';",
      ].join('\n'),
    );
    expect(
      rewriteImports("import { cn } from '@hoko/ui/lib/utils';", 'hooks/x.ts'),
    ).toBe("import { cn } from '../lib/utils';");
  });

  test('other packages are kept as is, including those with cn in their name', () => {
    const src = [
      "import { Slot } from 'radix-ui';",
      "import { clsx } from 'clsx';",
      "import x from 'cn-extra';",
      "import y from '@hoko/ui';",
    ].join('\n');
    expect(rewriteImports(src, 'components/a.tsx')).toBe(src);
  });
});
