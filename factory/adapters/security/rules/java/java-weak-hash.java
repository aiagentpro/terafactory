import java.security.MessageDigest;

class A {
  void f() throws Exception {
    // ruleid: java-weak-hash
    MessageDigest.getInstance("MD5");
    // ok: java-weak-hash
    MessageDigest.getInstance("SHA-256");
  }
}
