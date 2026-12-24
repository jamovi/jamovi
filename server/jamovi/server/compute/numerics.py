"""Numerical routines for the compute functions

These are in plain python, because numpy and scipy are large, and slow to load
"""

import math
import sys
from operator import mul


NaN = float('nan')


def quantile(values, prob):
    """Quantile by linear interpolation (R's type 7, and numpy's default)"""
    values = sorted(values)
    if len(values) == 0:
        raise ValueError('Data must not be empty')

    pos = (len(values) - 1) * prob
    index = math.floor(pos)
    frac = pos - index
    lower = values[index]
    upper = values[min(index + 1, len(values) - 1)]

    if lower == upper:
        return lower
    # working from the nearer value is more accurate
    if frac < 0.5:
        return lower + (upper - lower) * frac
    return upper - (upper - lower) * (1 - frac)


def rank(values):
    """Ranks from 1, where ties share their average rank, and NaNs stay NaN"""
    order = [ i for i, value in enumerate(values) if not math.isnan(value) ]
    order.sort(key=values.__getitem__)

    ranks = [ NaN ] * len(values)
    start = 0
    while start < len(order):
        value = values[order[start]]
        end = start + 1
        while end < len(order) and values[order[end]] == value:
            end += 1
        for i in order[start:end]:
            ranks[i] = (start + 1 + end) / 2
        start = end

    return ranks


def boxcox_lambda(values):
    """The maximum likelihood estimate of lambda for a box-cox transform

    For y, the centred logs of the values, this is the lambda which minimises
    the variance of z = (exp(lambda * y) - 1) / lambda. The log of that variance
    is convex in lambda, so its slope only ever increases, and the minimum is
    where the slope is zero.
    """
    if len(values) == 0:
        raise ValueError('Data must not be empty')
    if min(values) <= 0:
        raise ValueError('Data must be positive')
    if max(values) == math.inf:
        raise ValueError('Data must be finite')

    logs = [ math.log(value) for value in values ]
    if min(logs) == max(logs):
        raise ValueError('Data must not be constant')

    # scaling y to within +/-1 makes the search independent of the data's units
    centre = _mean(logs)
    scale = max(max(logs) - centre, centre - min(logs))
    y = [ (value - centre) / scale for value in logs ]

    lmbda = _find_root(lambda lmbda: _boxcox_slope(y, lmbda)) / scale

    # lambda can be large where the values vary little relative to their size,
    # i.e. years, so (as scipy does) limit it so the transform can't overflow
    largest = max(logs) if lmbda > 0 else -min(logs)
    if largest > 0:
        limit = _boxcox_limit(largest)
        lmbda = max(-limit, min(lmbda, limit))
    return lmbda


def _boxcox_slope(y, lmbda):
    """Half the slope of the log variance of z, with respect to lambda"""
    if abs(lmbda) < 1e-5:
        # the exact expressions lose their precision near zero, so use the
        # first terms of their taylor series
        z = [ v + lmbda * v * v / 2 for v in y ]
        dz = [ v * v / 2 + lmbda * v * v * v / 3 for v in y ]
    else:
        z = [ math.expm1(lmbda * v) / lmbda for v in y ]
        dz = [ (v * (1 + lmbda * w) - w) / lmbda for v, w in zip(y, z) ]

    mean = _mean(z)
    z = [ w - mean for w in z ]
    return math.fsum(map(mul, z, dz)) / math.fsum(map(mul, z, z))


def _boxcox_limit(log_value):
    """The lambda where exp(lambda * log_value) / lambda is as large as a
    float can be, with some room to spare"""
    log_max = math.log(sys.float_info.max / 10000)
    limit = log_max / log_value
    for _ in range(10):  # converges in a few
        limit = (log_max + math.log(limit)) / log_value
    return limit


def _mean(values):
    return math.fsum(values) / len(values)


def _find_root(func, tol=1e-10):
    """Find where an increasing function is zero"""

    # step out from zero until the root is between a and b
    a, at_a = 0.0, func(0.0)
    if at_a == 0:
        return a
    b = 1.0 if at_a < 0 else -1.0
    at_b = func(b)
    while (at_a < 0) == (at_b < 0) and at_b != 0:
        a, at_a = b, at_b
        b *= 2
        at_b = func(b)

    # the illinois variant of false position
    while at_b != 0 and abs(b - a) > tol * max(1, abs(b)):
        c = b - at_b * (b - a) / (at_b - at_a)
        if c == a or c == b:
            break
        at_c = func(c)
        if (at_c < 0) != (at_b < 0):
            a, at_a = b, at_b
        else:
            at_a /= 2
        converged = abs(c - b) <= tol * max(1, abs(c))
        b, at_b = c, at_c
        if converged:
            break

    return b
