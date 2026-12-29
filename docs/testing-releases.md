# Testing a release on Proxmox

Every release is tried on real Proxmox VE first (see [Versions](../CONTRIBUTING.md#versions)). You do not need spare servers for that: Proxmox runs inside a VM. This page describes the setup and lists what to check.

## The test network

One Proxmox host is enough. Everything runs in VMs of its own, on a VLAN of its own, so nothing touches your other machines.

| VM | Size | Job |
|---|---|---|
| Gateway | 2 cores, 4 GB, 50 GB | Router for the test VLAN, DHCP, and an NFS share that plays the NAS |
| Proxmox 1 to 3 | 6 cores, 12 GB, 90 GB each, CPU type `host` | Proxmox VE with one Shipli VM each |

- **Nested virtualization** has to be on: `cat /sys/module/kvm_intel/parameters/nested` (or `kvm_amd`) shows `Y` or `1`.
- **Close the way back.** On the gateway, allow the test VLAN to reach the internet and block all private networks. A mistake in a test then stays in the test.
- **Install Proxmox by itself.** With `proxmox-auto-install-assistant` the ISO fetches its answers from the gateway. All three hosts take about 10 minutes at the same time.
- **Do not join the hosts into a Proxmox cluster**, and give them all the same host name. That is the harder case for the installer.

### Disks

Three clusters inside VMs write a lot, and every write waits for the disk. On a SATA SSD shared with other VMs, this slows the others down as well. Watch `/proc/pressure/io`: if `some avg10` goes above 20, stop.

If the host has enough free memory, put the test disks there. They only have to live as long as the test:

```sh
mkdir -p /mnt/shipli-test && mount -t tmpfs -o size=75G,mode=700 shipli-test /mnt/shipli-test
truncate -s 90G /mnt/shipli-test/1.raw
qm set <id> --scsi0 "$(losetup -f --show /mnt/shipli-test/1.raw),cache=unsafe,discard=on,iothread=1,ssd=1"
```

Leave room for the other VMs, and run a small loop that stops the test VMs when free memory gets low.

A slow disk is worth one run on purpose: it found bugs that never show up on a fast one.

## What to check

Install the test version with the command from its release notes.

1. **Install:** automatic mode, three hosts, one wrong password. Close the window while it runs, then look at `shipli status`.
2. **Interrupt it:** switch a host off in the middle. `shipli status` has to name the step and the next command, and `shipli install` has to continue there.
3. **Use it:** deploy an app without a Dockerfile (Railpack), one with a Dockerfile, a database, a persistent folder. Push, roll back.
4. **Backup:** set `SHIPLI_BACKUP_TARGET` to the NFS share, run `shipli update <version>`, wait for the first backup.
5. **Restore:** a folder and a database in the interface, then `shipli restore shipli-db`, then `shipli restore all` on new VMs.
6. **Update:** from the last release to the test version. Apps have to keep running.
7. **Servers:** `shipli update-nodes`. Then switch off the host with the primary database and write to a database meanwhile: no confirmed row may be missing.
8. **Walls:** `infra/isolation-test.sh`.

## Clean up

Delete the test VMs with `qm destroy <id> --purge`, unmount the tmpfs, remove the ISO, and check that the storage is back where it was.
