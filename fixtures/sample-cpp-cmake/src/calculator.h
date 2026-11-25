#pragma once

namespace qsample {

class Calculator {
 public:
  int add(int a, int b) const;
  int sub(int a, int b) const;
  int scaled_add(int a, int b) const;
};

}  // namespace qsample
