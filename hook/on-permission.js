#!/usr/bin/env node
'use strict';
// Claude Code 'permission' hook for Claude Notifier. All logic lives in core.js.
require('./core').runHook('permission').finally(() => process.exit(0));
