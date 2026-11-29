# Plot 12 (friends' PCs) claims

build: #2412
shared: public/machine-agent.mjs public/machine-setup.js public/worker-agent.mjs src/owner-busy.ts src/machines.ts README.md tools/affected-map.txt test/typecheck-baseline.json test/access-matrix.snapshot.json test/machine-agent-jobs.test.ts test/machines.test.ts test/owner-busy.test.ts test/machine-setup.test.js tools/ci-runner/runner-slot.ps1 tools/ci-runner/runner-slot.sh tools/ci-runner/launch-slot.ps1 tools/ci-runner/launch-slot.sh public/runner-agent.mjs src/runner-slots.ts
#2416: tools/ci-runner/install-runner-agent.ps1
#2418: src/runner-pool.ts src/machine-roles.ts
#2419: src/machine-jobs.ts src/machine-pause.ts tools/ci-upload.sh
#2420: src/attention.ts src/needs.ts src/push.ts
#2421: public/machine-connect.js public/role-setup-agent.mjs public/role-setup.js src/machine-join.ts
