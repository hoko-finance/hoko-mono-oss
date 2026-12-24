import { expect, test } from 'bun:test';
import { Command, CommandInput } from '@hoko/ui';
import { render } from '@testing-library/react';
import { setupDom } from '../test/dom';

setupDom();

// Apple's password autofill reads 「代码」 in a placeholder as a one-time
// code and pops its prompt over the results, unless the field's name says
// it is a search box (the reason is on CommandInput)
test('search boxes say so in their name', () => {
  const { container } = render(
    <Command>
      <CommandInput placeholder='搜索代码或名称' />
    </Command>,
  );
  expect(container.querySelector('input')?.name).toBe('search');
});
