#!/usr/bin/env python3
import math
WINDOW=33000
WARNING_UP=0.75
CRITICAL_UP=0.90
NORMAL_DOWN=0.65
CRITICAL_DOWN=0.80

def state(util, prev):
    if util>=CRITICAL_UP:
        return "critical"
    if util>=WARNING_UP and prev=="normal":
        return "warning"
    if prev=="critical" and util<CRITICAL_DOWN:
        return "warning"
    if prev=="warning":
        if util< NORMAL_DOWN:
            return "normal"
        return "warning"
    return prev

prev="normal"
for tokens in [15000,18000,21000,24000,27000,30000]:
    util=tokens/WINDOW
    s=state(util,prev)
    print(f"{tokens}/{WINDOW}={util*100:.1f}% -> {s}")
    prev=s
