import { describe, expect, it } from 'vitest';

import { PACKAGE_NAME as CLI_PACKAGE_NAME } from '@prs/cli';
import { PACKAGE_NAME as CORE_PACKAGE_NAME } from '@prs/core';
import { PACKAGE_NAME as PLUGIN_DSH_PACKAGE_NAME } from '@madteacher/dsh-presentation-studio';
import { PACKAGE_NAME as RUNTIME_PACKAGE_NAME } from '@prs/runtime';
import { PACKAGE_NAME as VERIFY_PACKAGE_NAME } from '@prs/verify';

describe('workspace packages', () => {
  it('@prs/core exports its package name', () => {
    expect(CORE_PACKAGE_NAME).toBe('@prs/core');
  });

  it('@prs/runtime exports its package name', () => {
    expect(RUNTIME_PACKAGE_NAME).toBe('@prs/runtime');
  });

  it('@madteacher/dsh-presentation-studio exports its package name', () => {
    expect(PLUGIN_DSH_PACKAGE_NAME).toBe('@madteacher/dsh-presentation-studio');
  });

  it('@prs/cli exports its package name', () => {
    expect(CLI_PACKAGE_NAME).toBe('@prs/cli');
  });

  it('@prs/verify exports its package name', () => {
    expect(VERIFY_PACKAGE_NAME).toBe('@prs/verify');
  });
});
