---
tags:
  - lab
  - benchmark
aliases:
  - 优化器实验
---
# Lab 1 - Optimizer Benchmark

## Experiment Setup

All runs train a 2-layer MLP for 30 epochs on the same train/validation split (`seed = 42`).

## Validation Results

| Run | Optimizer | Learning Rate | Weight Decay ($\lambda$) | Val Loss | Val Accuracy |
| --- | --- | --- | --- | --- | --- |
| R1 | SGD | `0.1` | `0.0` | `0.412` | `86.4%` |
| R2 | SGD + Momentum | `0.05` | `1e-4` | `0.338` | `89.2%` |
| R3 | Adam | `1e-3` | `1e-4` | `0.319` | `90.1%` |
| R4 | AdamW | `3e-4` | `1e-2` | `0.294` | `91.3%` |

## Takeaway

`AdamW` achieved the lowest validation loss (`0.294`) and highest accuracy (`91.3%`) without extra learning-rate warmup.
