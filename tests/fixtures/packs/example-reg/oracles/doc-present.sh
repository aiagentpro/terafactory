#!/bin/sh
# Proves docs/technical.md exists in the revision: a typed verdict on the last line.
if [ -s docs/technical.md ]; then
  printf '{"outcome":"PASS","summary":{"document":"docs/technical.md","present":true}}\n'
else
  printf '{"outcome":"FAIL","summary":{"document":"docs/technical.md","present":false}}\n'
fi
