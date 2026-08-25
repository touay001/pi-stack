# Version snapshot — pi-stack

_Regenerate after any upgrade: `./scripts/collect-versions.sh`_

Captured: 2026-08-25T03:02:55+10:00

## Host
| Component | Version |
|---|---|
| OS | CachyOS |
| Kernel | 7.2.0-1-cachyos |
| GPU | NVIDIA GeForce RTX 5060 Ti + NVIDIA GeForce RTX 4070 Ti SUPER |
| NVIDIA driver | 610.57.04 |

## Core stack
| Component | Version | Path / note |
|---|---|---|
| pi (coding agent) | 0.84.3 | ~/.local/lib/node_modules/@earendil-works/pi-coding-agent |
| prime-agent | 0.8.0 | /usr/local/lib/node_modules/prime-agent (same engine as pi) |
| node | v24.11.1 | |
| llama-swap | version: v240 (6b5320d), built at 2026-07-15T01:08:41Z | ~/.local/bin/llama-swap, systemd --user unit |
| python (system) | Python 3.14.7 | |
| python (kernel venv) | Python 3.14.2 | ~/.pi/agent/extensions/kernel/venv (uv-managed) |

## Kernel-venv packages (iPython state layer)
```
asttokens==3.0.2
comm==0.2.3
debugpy==1.8.21
executing==2.2.1
ipykernel==7.3.0
ipython==9.16.1
ipython-pygments-lexers==1.1.1
jedi==0.20.0
jupyter-client==8.9.1
jupyter-core==5.9.1
matplotlib-inline==0.2.2
nest-asyncio2==1.7.2
packaging==26.3
parso==0.8.7
pexpect==4.9.0
platformdirs==4.11.3
prompt-toolkit==3.0.53
psutil==7.2.2
ptyprocess==0.7.0
pure-eval==0.2.3
pygments==2.20.0
python-dateutil==2.9.0.post0
pyzmq==27.1.0
six==1.17.0
stack-data==0.6.3
tornado==6.5.8
traitlets==5.16.1
typing-extensions==4.16.0
wcwidth==0.8.2
```

## Models served by llama-swap (id · weights · -c · flags of note)
```
qwen2.5-coder              qwen2.5-coder-3b-instruct-q4_k_m.gguf                -c 32768  fa
muse-glimmer               muse-glimmer-30B-kquant-17gb.gguf                    -c 98304  fa
ornith1.0-35b-nvfp4        ornith-1.0-35b-NVFP4-MTP.gguf                        -c 65536  nofa
ornith1.0-35b-nvfp4-nospec ornith-1.0-35b-NVFP4-MTP.gguf                        -c 65536  nofa
ornith1.0-35b-ud-q4        Ornith-1.0-35B-UD-Q4_K_XL.gguf                       -c 65536  nofa,ud
```

## llama-server build
```
--- /home/akram/.config/llama.cpp-0b1bad1/build/bin/llama-server
version: 1 (0b1bad1)
built with GNU 16.1.1 for Linux x86_64
--- /home/akram/.config/llama.cpp-b10331/build/bin/llama-server
version: 0 (unknown)
built with GNU 16.1.1 for Linux x86_64
```

## pi-side critical config (from config/, verified working values)
| Setting | pi | prime |
|---|---|---|
| reserveTokens | 8192 | 8192 |
| keepRecentTokens | 6000 | 6000 |
| contextWindow · qwen2.5-coder | 16384 (maxTokens 4096) | 16384 (maxTokens 4096) |
| contextWindow · muse-glimmer | 49152 (maxTokens 98304) | 49152 (maxTokens 98304) |
| contextWindow · ornith1.0-35b-nvfp4 | 32768 (maxTokens 65536) | 32768 (maxTokens 65536) |
| contextWindow · ornith1.0-35b-nvfp4-nospec | 32768 (maxTokens 65536) | 32768 (maxTokens 65536) |
| contextWindow · ornith1.0-35b-ud-q4 | 32768 (maxTokens 65536) | 32768 (maxTokens 65536) |
