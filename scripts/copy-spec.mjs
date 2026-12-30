#!/usr/bin/env node
/**
 * The office protocol travels with the built pages: a running Agent
 * Quarter hands it out at /office/v1/spec, so an AI that builds an
 * office always reads the version that this copy speaks.
 */
import { copyFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
copyFileSync(join(root, 'protocol', 'SPEC.md'), join(root, 'dist', 'office-protocol.md'));
