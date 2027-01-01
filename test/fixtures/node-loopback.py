#!/usr/bin/env python3
"""Run the node's generated Xray listeners against an isolated HTTP fixture.

Only the test node gets this executable. Redirect its exit to the loopback
fixture so reaching it directly from the panel cannot pass the test.
"""
import json
import os
import sys

binary = os.environ['TEST_NODE_BIN']
if sys.argv[1:3] != ['run', '-c']:
    os.execv(binary, [binary, *sys.argv[1:]])

with open(sys.argv[3], encoding='utf-8') as fh:
    config = json.load(fh)
for inbound in config['inbounds']:
    inbound['listen'] = '127.0.0.1'
port = int(os.environ['TEST_ORIGIN_PORT'])
for outbound in config['outbounds']:
    assert outbound['protocol'] == 'freedom'
    outbound['settings'] = {
        'redirect': '127.0.0.1:' + str(port),
        'firewall': [{'action': 'allow', 'ip': ['127.0.0.1'], 'port': str(port)}],
    }
config['log'] = {'loglevel': 'warning', 'error': os.path.join(os.environ['NEXV_DATA_DIR'], 'exit.log')}
path = sys.argv[3] + '.fixture.json'
with open(path, 'w', encoding='utf-8') as fh:
    json.dump(config, fh)
os.execv(binary, [binary, 'run', '-c', path])
