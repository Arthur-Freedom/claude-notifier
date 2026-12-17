#!/usr/bin/env node
'use strict';
// Claude Code 'stop' hook for Claude Notifier. All logic lives in core.js.
require('./core').runHook('stop').finally(() => process.exit(0));
