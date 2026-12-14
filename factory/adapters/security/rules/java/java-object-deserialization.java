import java.io.ObjectInputStream;

class A {
  Object f(ObjectInputStream in) throws Exception {
    // ruleid: java-object-deserialization
    return in.readObject();
  }
}
