---
tags:
  - optimization
  - gradient-descent
aliases:
  - 梯度下降
  - GD
---
# Lecture 1 - Gradient Descent

## Core Update Rule

Gradient descent minimizes a differentiable objective $L(\theta)$ by moving in the opposite direction of the gradient $\nabla L(\theta)$:

$$\theta_{t+1} = \theta_t - \eta \nabla L(\theta_t)$$

- Step size $\eta$ (learning rate) controls stability and convergence speed.
- When $\eta$ is too large, updates overshoot the valley and diverge.
- When $\eta$ is too small, convergence stalls on flat plateaus.

## Optimizer Comparison

| Optimizer | Memory Overhead | Adaptive Step Size | Typical Learning Rate | Best Use Case |
| --- | --- | --- | --- | --- |
| SGD | $O(d)$ | No | `1e-1` | Vision backbones with cosine schedule |
| SGD + Momentum | $O(2d)$ | No | `1e-2` | Smooth convex or well-tuned CNN training |
| Adam | $O(3d)$ | Yes | `1e-3` | Default baseline for noisy gradients |
| AdamW | $O(3d)$ | Yes | `3e-4` | Transformers with decoupled weight decay |
