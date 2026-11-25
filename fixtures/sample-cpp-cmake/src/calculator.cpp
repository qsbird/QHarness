#include "calculator.h"

#include "mini_math/math_const.h"

namespace qsample {

int Calculator::add(int a, int b) const {
  return a + b;
}

int Calculator::sub(int a, int b) const {
  return a - b;
}

int Calculator::scaled_add(int a, int b) const {
  return (a + b) * mini_math::kScaleFactor;
}

}  // namespace qsample
