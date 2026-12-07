---
tags:
  - regularization
  - generalization
aliases:
  - 正则化
  - weight-decay
---
# Lecture 2 - Regularization

## L2 Penalty and Weight Decay

Adding an $L_2$ penalty with coefficient $\lambda$ shrinks large weights toward zero:

$$L_{\text{reg}}(\theta) = L(\theta) + \frac{\lambda}{2} \|\theta\|_2^2$$

- For plain SGD, $L_2$ regularization is equivalent to decoupled weight decay.
- For adaptive methods like Adam, decoupled weight decay (`AdamW`) avoids rescaling the decay term by the adaptive second moment.

## Early Stopping

Stop training when validation loss stops improving for $p$ consecutive epochs (patience) and restore the best checkpoint.

## Dropout

Randomly zeroing hidden activations with probability $p$ during training acts as an implicit ensemble of sub-networks.
