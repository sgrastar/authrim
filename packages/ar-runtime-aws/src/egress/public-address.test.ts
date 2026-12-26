import { describe, expect, it } from 'vitest';
import { isPublicAddress } from './public-address';

describe('isPublicAddress', () => {
  it.each([
    ['unspecified', ['0.0.0.0', '0.1.2.3', '::']],
    ['loopback', ['127.0.0.1', '127.255.255.254', '::1']],
    ['private', ['10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1']],
    ['carrier-grade NAT', ['100.64.0.1', '100.127.255.255']],
    ['link-local', ['169.254.0.1', '169.254.100.1', 'fe80::1', 'fe80::1%en0', 'febf::1']],
    ['the metadata service', ['169.254.169.254', 'fd00:ec2::254']],
    ['unique local', ['fc00::1', 'fdff::1']],
    ['multicast', ['224.0.0.1', '239.255.255.255', 'ff02::1']],
    ['reserved and broadcast', ['240.0.0.1', '255.255.255.255']],
    [
      'protocol assignments, documentation and benchmarks',
      ['192.0.0.1', '192.0.2.1', '192.88.99.1', '198.18.0.1', '198.51.100.1', '203.0.113.1'],
    ],
    ['IPv6 documentation', ['2001:db8::1', '3fff::1']],
    [
      'IPv4 inside IPv6, whatever the IPv4 address',
      [
        '::ffff:127.0.0.1',
        '::ffff:10.0.0.1',
        '::ffff:7f00:1',
        '::ffff:8.8.8.8',
        '::127.0.0.1',
        '64:ff9b::7f00:1',
        '64:ff9b:1::1',
        '2002:7f00:1::1',
        '2001:0:4136:e378:8000:63bf:3fff:fdd2',
      ],
    ],
    ['other special IPv6', ['100::1', 'fec0::1', '5f00::1']],
    ['no address', ['', 'localhost', '1.2.3', '0x7f.1', '2130706433']],
  ])('refuses %s', (_name, addresses) => {
    for (const address of addresses)
      expect([address, isPublicAddress(address)]).toEqual([address, false]);
  });

  it('accepts public addresses, up to the edges of the refused ranges', () => {
    for (const address of [
      '8.8.8.8',
      '9.255.255.255',
      '11.0.0.0',
      '100.63.255.255',
      '100.128.0.0',
      '126.255.255.255',
      '128.0.0.0',
      '169.253.255.255',
      '169.255.0.0',
      '172.15.255.255',
      '172.32.0.0',
      '192.167.255.255',
      '192.169.0.0',
      '223.255.255.255',
      '2404:6800:4004:80a::200e',
      '2606:4700::1111',
      '2001:4860:4860::8888',
    ])
      expect([address, isPublicAddress(address)]).toEqual([address, true]);
  });
});
