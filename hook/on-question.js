#!/usr/bin/env node
'use strict';
// Claude Code 'question' hook for Claude Notifier. All logic lives in core.js.
require('./core').runHook('question').finally(() => process.exit(0));
