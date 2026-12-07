# Optimization & Generalization

> **My handwritten study note**: Always check whether the paper uses coupled L2 or decoupled AdamW before reproducing results. This paragraph stays untouched when MCP or BYOK updates managed sections below.

<!-- course-wiki:section-start lecture-1-gradient-descent -->
## Gradient Descent & Optimizers

Gradient descent updates parameters via $\theta_{t+1} = \theta_t - \eta \nabla L(\theta_t)$ ([[Lecture 1 - Gradient Descent#Core Update Rule]]).

- `AdamW` is the recommended baseline for Transformers (`3e-4`, $O(3d)$ memory) per [[Lecture 1 - Gradient Descent#Optimizer Comparison]].
<!-- course-wiki:section-end lecture-1-gradient-descent -->

<!-- course-wiki:section-start lecture-2-regularization -->
## Regularization & Weight Decay

An $L_2$ penalty adds $\frac{\lambda}{2}\|\theta\|_2^2$ to the loss, which equals decoupled weight decay for SGD but differs for adaptive optimizers like Adam ([[Lecture 2 - Regularization#L2 Penalty and Weight Decay]]).
<!-- course-wiki:section-end lecture-2-regularization -->
